import { isAskWorkspace } from "../solo/ask-workspace-id";
import { ASK_CHAT_LABEL, soloLabels } from "../solo/labels";
import type { ChannelDetailsCapability } from "./channel-details";
import type {
  SidebarAssignmentIntent,
  SidebarAssignmentMutator,
  SidebarGroups,
  SidebarPreferences,
} from "./sidebar-preferences";

/** The workspace dialog can report partial success and preserve its draft. */
export class AskFilingError extends Error {}

export async function writeChatAssignment(
  intent: SidebarAssignmentIntent & { channelId: string },
  write: SidebarAssignmentMutator,
  readAfterWrite: (signal?: AbortSignal) => Promise<SidebarPreferences>,
  details: ChannelDetailsCapability | undefined,
  signal: AbortSignal,
) {
  const id = intent.channelId;
  const source = intent.expectedSectionId;
  const target = intent.createSection?.id ?? intent.sectionId;
  if (source === undefined || !target || isAskWorkspace(target))
    return { groups: await write(intent, signal), kept: false };
  const placement = async () => {
    const verified = await readAfterWrite(signal);
    if (verified.workspaceMigrationPending)
      throw new Error("Workspace placement is unavailable.");
    const { sections, assignments, sectionOrder, legacyTemplates } = verified;
    return {
      sections,
      assignments,
      ...(sectionOrder ? { sectionOrder } : {}),
      ...(legacyTemplates ? { legacyTemplates } : {}),
    };
  };
  const previous = await placement();
  if (
    (previous.assignments[id] ?? null) !== source &&
    previous.assignments[id] !== target
  )
    throw new AskFilingError(
      "This chat moved elsewhere. Check its current workspace.",
    );
  if (!details?.available) throw new Error("Chat lifetime is unavailable.");
  if (details.snapshot(id)) await details.check(id, signal);
  const current = await details.load(id, signal);
  // A Stable client can file an ordinary conversation in an Ask section.
  if (
    current.visibility !== "private" ||
    !soloLabels(current.labels) ||
    (source === null && !current.labels?.includes(ASK_CHAT_LABEL))
  )
    return { groups: await write(intent, signal), kept: false };
  if (previous.assignments[id] === target) {
    if (current.ttlSeconds === undefined)
      return { groups: previous, kept: true };
    throw new AskFilingError(
      "This chat is already filed. Check its current lifetime.",
    );
  }
  // An interruption may leave a kept chat in Ask. A filed chat must never
  // expire because the app closed between these two relay writes.
  if (current.ttlSeconds !== undefined) {
    try {
      await details.save(
        current,
        { ...current, ttlSeconds: undefined },
        signal,
      );
    } catch (error) {
      if (details.snapshot(id)?.status !== "unconfirmed") throw error;
      const checked = await details.check(id, signal).catch(() => undefined);
      if (!checked || checked.ttlSeconds !== undefined)
        throw new AskFilingError(
          "Could not verify the chat’s lifetime. Check it before retrying the move.",
        );
    }
  }
  try {
    return { groups: await write(intent, signal), kept: true };
  } catch {
    // A failed response can follow a durable write. Never recreate the
    // workspace or reset a countdown to compensate for a lost response.
    let saved: SidebarGroups;
    try {
      saved = await placement();
    } catch {
      throw new AskFilingError(
        "Chat kept. Couldn’t confirm its workspace. Check the workspace before retrying.",
      );
    }
    if (saved.assignments[id] === target) return { groups: saved, kept: true };
    if ((saved.assignments[id] ?? null) !== source)
      throw new AskFilingError("Chat kept. Its workspace changed elsewhere.");
    throw new AskFilingError(
      "Chat kept. Couldn’t move it to this workspace. Try again.",
    );
  }
}
