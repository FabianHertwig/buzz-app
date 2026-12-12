import type { ChannelMessage } from "../relay/contracts";
import { calendarDay } from "../../shared/datetime";

export function continuesMessageGroup(
  previous: ChannelMessage | undefined,
  current: ChannelMessage,
): boolean {
  return (
    !!previous &&
    !previous.membership &&
    !current.membership &&
    // Legacy output has no workflow ID: one relay signer is not one workflow.
    !previous.workflowOwnerId &&
    !current.workflowOwnerId &&
    !current.sentFromThread &&
    !previous.sentFromThread &&
    // A relayed line is another agent's, never part of its signer's group.
    !previous.relayedFrom?.verified &&
    !current.relayedFrom?.verified &&
    // A thread title is its own line, the way its thread is its own topic.
    !previous.threadTitle &&
    !current.threadTitle &&
    previous.channelId === current.channelId &&
    previous.authorId === current.authorId &&
    // Agent activity stacks under anything; details are for people too, so
    // they stack with the author's messages.
    (current.audience === "agents" || previous.audience !== "agents") &&
    current.createdAt >= previous.createdAt &&
    current.createdAt - previous.createdAt <= 5 * 60 &&
    calendarDay(previous.createdAt) === calendarDay(current.createdAt)
  );
}

/** Only same-author activity can bridge two public messages. */
export function publicMessageNeighbor(
  rows: readonly ChannelMessage[],
  index: number,
  direction: -1 | 1,
  gutterIds?: ReadonlySet<string>,
) {
  for (
    let next = index + direction;
    next >= 0 && next < rows.length;
    next += direction
  ) {
    const row = rows[next];
    if (!row || gutterIds?.has(row.id)) continue;
    if (row.audience !== "agents") return row;
    if (rows[index] && row.authorId !== rows[index]?.authorId) return undefined;
  }
  return undefined;
}

/** The conversation's latest message for its working cue: the newest public
 * message, past agent-only activity and membership notes. A note about who
 * joined or left sits beside the work it follows; it never pushes a live
 * bubble out of view of the conversation's end. */
export function latestConversationMessage(rows: readonly ChannelMessage[]) {
  return newestRow(rows, (row) => row.audience !== "agents" && !row.membership);
}

/** The newest row passing `test`, without copying every row before it. */
export function newestRow(
  rows: readonly ChannelMessage[],
  test: (row: ChannelMessage) => boolean,
) {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row && test(row)) return row;
  }
  return undefined;
}

/** Consecutive eligible titles share a measured seam. Day and unread dividers
 * remain in chronological order rather than disappearing inside a stack. */
export function gutterRuns(
  rows: readonly ChannelMessage[],
  eligible: (row: ChannelMessage) => boolean,
  boundary?: string,
) {
  const runs: { ids: string[]; gutter: ChannelMessage[] }[] = [];
  let run: (typeof runs)[number] | undefined;
  for (const row of rows) {
    if (!eligible(row)) {
      run = undefined;
      continue;
    }
    if (
      !run ||
      row.id === boundary ||
      calendarDay(run.gutter[0]?.createdAt ?? row.createdAt) !==
        calendarDay(row.createdAt)
    ) {
      run = { ids: [], gutter: [] };
      runs.push(run);
    }
    run.ids.push(row.id);
    run.gutter.push(row);
  }
  return runs;
}
