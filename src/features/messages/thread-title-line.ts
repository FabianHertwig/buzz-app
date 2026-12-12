import type { ChannelMessage } from "../relay/contracts";
import { plainText } from "../markdown/plain-text";

/** Content eligibility is shared by the ordinary title row and the gutter.
 * Renderer claims and whether threads can open are decided by the caller. */
export function isThreadTitleLine(
  row: ChannelMessage,
  startsThreads = true,
): boolean {
  return (
    !!row.threadTitle &&
    // A claim on the original covers the one line the author sent; a claim
    // made in an edit covers the content the author keeps.
    (!!row.threadTitleFromEdit || !/[\r\n]/.test(row.content.trim())) &&
    !!threadTitleText(row.content) &&
    !row.threadRootId &&
    (startsThreads || row.replyCount > 0) &&
    row.delivery !== "failed" &&
    row.delivery !== "unknown" &&
    !!row.content.trim() &&
    !row.attachments.length &&
    !row.forward &&
    // A Send to channel copy belongs to its source thread and keeps its banner.
    !row.sentFromThread &&
    !row.diff &&
    !row.agentEnvelope &&
    !row.pluginRequest &&
    // An agents-only title stays quiet; a details post keeps its brief.
    row.audience !== "details" &&
    !row.workflowOwnerId &&
    !row.membership &&
    !row.huddle
  );
}

/** Whether the author can make this message a thread title in an edit: the
 * title line could show it, and an edit would keep everything it shows. An
 * edit cannot carry `message-data`. */
export function canClaimThreadTitle(row: ChannelMessage): boolean {
  return (
    !row.messageData &&
    isThreadTitleLine({ ...row, threadTitle: true, threadTitleFromEdit: true })
  );
}

/** One notification-style title: Markdown flattened and spoilers hidden. */
export function threadTitleText(content: string) {
  return plainText(content, { limit: 280 });
}
