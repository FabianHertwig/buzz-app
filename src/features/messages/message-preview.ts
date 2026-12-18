import { plainText, PREVIEW_SOURCE_LIMIT } from "../markdown/plain-text";
import { detailsBrief } from "../relay/audience";
import type { ChannelMessage } from "../relay/contracts";
import { projectForward } from "../relay/fold";
import { visibleHtmlSource } from "../relay/message-content";
import { withoutRelayNotice } from "../relay/relayed-from";
import { parseMediaTimeReply } from "./media-timecode";

/** Use only the host's ordinary fallback body. Never ask a renderer whether
 * it claims the message or parse structured metadata as presentation. */
function displayable(content: string) {
  // A malformed envelope can survive folding. Err on the side of hiding
  // ambiguous object/array payloads, including partial ones.
  const text = visibleHtmlSource(content).trimStart();
  if (
    /^(?:\{|\[\s*(?:[{"[\]]|(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)\s*(?:,|\](?![([]))))/.test(
      text,
    )
  )
    return false;
  return !!plainText(content, { gfm: true });
}

type Preview = { body?: ChannelMessage; quote?: ChannelMessage } | string;

export function messagePreview(row: ChannelMessage): Preview {
  if (row.diff) return "Diff";
  if (row.huddle) return "Huddle";
  if (row.membership || row.audience === "agents") return "Message";

  const source = row.forward?.note ?? row.content;
  // Forward projection and details extraction both parse Markdown. Fall back
  // before either step because truncation can split a spoiler or link definition.
  const sourceLength =
    source.length + (row.forward?.snapshot.content.length ?? 0);
  if (sourceLength > PREVIEW_SOURCE_LIMIT) return "Message";
  const shown = row.relayedFrom?.verified
    ? withoutRelayNotice(source, row.relayedFrom.notice)
    : source;
  const note = parseMediaTimeReply(shown)?.content ?? shown;
  const forward =
    row.forward &&
    projectForward(
      { ...row.forward, note },
      new Set(row.attachments.map(({ url }) => url)),
    );
  const text = forward?.note.content ?? note;
  const content = row.audience === "details" ? detailsBrief(text) : text;
  const removed = source.length - note.length;
  const seams =
    forward?.note.seams ??
    row.attachmentSeams?.flatMap((at) => (at >= removed ? [at - removed] : []));
  const result: Exclude<Preview, string> = {};
  if (content.trim()) {
    if (!displayable(content)) return "Message";
    result.body = {
      ...row,
      content,
      ...(seams ? { attachmentSeams: seams } : {}),
    };
  }

  // A copy has its own Markdown definitions and frozen mention bindings.
  // A details message stops at the brief, even when it also carries a copy.
  if (row.forward && forward && row.audience !== "details") {
    const { snapshot } = row.forward;
    if (!displayable(forward.snapshot.content))
      return result.body ? result : "Forwarded message";
    const { edited: _edited, ...original } = row;
    result.quote = {
      ...original,
      content: forward.snapshot.content,
      mentions: [],
      mentionReferences: snapshot.mentionLabels?.map(({ id }) => id) ?? [],
      mentionLabels: snapshot.mentionLabels ?? [],
      emoji: snapshot.emoji ?? [],
      attachmentSeams: forward.snapshot.seams,
    };
  }
  return result.body || result.quote || row.attachments.length
    ? result
    : "Message";
}
