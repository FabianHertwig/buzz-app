// Where a session's transcript is cut for a copy of it that ends at one Buzz
// message. Claude Code continues a copy from an assistant record (its
// `--resume-session-at`), so the cut is the last one of the turn the message
// belongs to: a turn is never copied half done, with a tool call unanswered.
import {
  promptEventIds,
  promptSections,
  sentEventIds,
  STEER,
} from "../../features/agents/activity-transcript";

type Json = { [key: string]: unknown };
const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const str = (value: unknown) => (typeof value === "string" ? value : "");
const blocks = (value: unknown) =>
  (Array.isArray(value) ? value : []).flatMap((block) => {
    const entry = object(block);
    return entry ? [entry] : [];
  });
const text = (value: unknown) =>
  typeof value === "string"
    ? value
    : blocks(value)
        .map((block) => str(block.text))
        .filter(Boolean)
        .join("\n");

/** The uuid of the last assistant record of the turn that Buzz event `event`
 * began, steered or was posted in, in the session file `file`. Undefined when
 * the file names no such event, or its turn has no assistant record yet. */
export function forkPoint(file: string, event: string): string | undefined {
  /** The latest turn's last assistant record, and whether it has the event. */
  let last: string | undefined;
  let found = false;
  for (const line of file.split("\n")) {
    let entry: Json | undefined;
    try {
      entry = object(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry || entry.isSidechain || entry.isMeta || !str(entry.uuid))
      continue;
    if (entry.type === "attachment") {
      const attachment = object(entry.attachment);
      if (
        attachment?.type === "queued_command" &&
        names(str(attachment.prompt), event)
      )
        found = true;
      continue;
    }
    const message = object(entry.message);
    if (!message) continue;
    if (entry.type === "assistant") {
      last = str(entry.uuid);
      continue;
    }
    if (entry.type !== "user") continue;
    const results = blocks(message.content).filter(
      (block) => block.type === "tool_result",
    );
    if (results.length) {
      if (
        results.some(
          (result) =>
            !result.is_error &&
            sentEventIds(text(result.content)).includes(event),
        )
      )
        found = true;
      continue;
    }
    const prompt = text(message.content);
    const steer = promptSections(prompt).some(({ tag }) => tag === STEER);
    // A prompt that is no steer opens the next turn, which ends the one before.
    if (!steer) {
      if (found) return last;
      last = undefined;
    }
    if (names(prompt, event)) found = true;
  }
  return found ? last : undefined;
}

/** Whether a prompt is for `event`, itself or within an older steer. */
function names(prompt: string, event: string): boolean {
  const sections = promptSections(prompt);
  if (promptEventIds(sections).includes(event)) return true;
  const steer = sections.find(({ tag }) => tag === STEER);
  return !!steer && promptEventIds(promptSections(steer.body)).includes(event);
}
