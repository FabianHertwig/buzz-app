// A channel created from a sidebar section and/or a channel template, by name
// or id, as plugins ask: resolved to the same setup New channel sends.
import type { LocalAgents } from "../agents/local";
import type { RelaySession } from "../relay/session";
import { availableDefaults, loadChannelSetup } from "../solo/workspace";
import { ChannelCreationError } from "./errors";
import { channelTemplates, templateAgents } from "./local";
import type { ChannelSetup } from "./setup";

export type ChannelCreationNames = Readonly<{
  /** A sidebar section's id or name: the channel is filed there, with the
   * section's default template unless `template` is given. */
  section?: string | undefined;
  /** A channel template's id or name. */
  template?: string | undefined;
}>;

/** The one item `ref` names: by id, else by trimmed, case-insensitive name. */
function pick<T extends Readonly<{ id: string; name: string }>>(
  items: readonly T[],
  ref: string,
  kind: "section" | "template",
): T {
  const byId = items.find((item) => item.id === ref);
  if (byId) return byId;
  const name = ref.trim().toLowerCase();
  const found = items.filter((item) => item.name.trim().toLowerCase() === name);
  if (found.length > 1)
    throw new ChannelCreationError(
      `${kind}_ambiguous`,
      `${found.length} ${kind}s are named ${ref}.`,
    );
  if (!found[0])
    throw new ChannelCreationError(
      `${kind}_not_found`,
      `No ${kind} named ${ref}.`,
    );
  return found[0];
}

/** The section's id, from a fresh, complete read of your sidebar. */
async function sectionId(session: RelaySession, ref: string) {
  const store = session.sidebarPreferences;
  await store.refresh();
  const state = store.snapshot();
  if (!store.writable || state.status !== "ready" || state.cached)
    throw new Error(
      state.error ??
        "Sidebar sections couldn’t load. Retry creating the channel.",
    );
  return pick(state.data?.sections ?? [], ref, "section").id;
}

/** The setup `names` ask for. A failure that retrying could fix has no
 * code; nothing is created either way. */
export async function namedSetup(
  session: RelaySession,
  local: LocalAgents | undefined,
  { section, template }: ChannelCreationNames,
): Promise<ChannelSetup> {
  const groupId =
    section === undefined ? "" : await sectionId(session, section);
  if (template === undefined) {
    const defaults = await loadChannelSetup(
      session,
      groupId,
      section !== undefined,
    );
    return {
      groupId,
      templateId: defaults.templateId,
      canvas: defaults.canvas,
      agents: defaults.agents,
    };
  }
  const chosen = pick(channelTemplates.snapshot(), template, "template");
  const teams = local?.snapshot().teams;
  if (chosen.teams.length && !teams)
    throw new Error("Agents teams couldn’t load. Retry creating the channel.");
  const { agents } = await availableDefaults(
    session,
    templateAgents(chosen, teams ?? []),
    "creating the channel",
  );
  return { groupId, templateId: chosen.id, canvas: chosen.canvas, agents };
}
