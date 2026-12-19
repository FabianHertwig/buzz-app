import { knownAgentPubkeys } from "../agents/known";
import type { ChannelMessage } from "../relay/contracts";
import type { ComposerSession } from "./composer-session";
import { archivedMention } from "./mention-admission";
import { followupDraft, type MentionDraft } from "./mention-draft";
import { rememberAgentsPreference } from "./mention-preferences";

/** The next scoped draft remembers only exact agents notified by the sent message. */
export function rememberedMentions(
  session: ComposerSession,
  draft: MentionDraft,
  notified: readonly string[],
  channelId?: string,
): MentionDraft {
  const partner = channelId ? dmPartner(session, channelId) : undefined;
  const agents = knownAgentPubkeys(
    session.profiles.snapshot(),
    session.agentChoices.snapshot(),
  );
  return followupDraft(
    rememberAgentsPreference()
      ? draft.recipients.filter(
          (item) =>
            agents.has(item.pubkey) &&
            item.pubkey !== partner &&
            notified.includes(item.pubkey) &&
            !archivedMention(session, item.pubkey),
        )
      : [],
  );
}

/** A composer with nothing saved starts with the agents the viewer's latest
 * message in its conversation notified, under their current known names:
 * relay history, not a saved draft, so every device derives the same prefill.
 * Classification matches rememberedMentions; a key with no known name is
 * skipped, since a mention span must read `@Name`. */
export function seedMentions(
  session: ComposerSession,
  seed: Pick<ChannelMessage, "mentions"> &
    Partial<Pick<ChannelMessage, "channelId">>,
): MentionDraft {
  const profiles = session.profiles.snapshot();
  const choices = session.agentChoices.snapshot().identities;
  const candidates = [...new Set(seed.mentions)].flatMap((pubkey) => {
    const name =
      profiles.get(pubkey)?.name ??
      choices.find((agent) => agent.pubkey === pubkey)?.name;
    return name ? [{ pubkey, name }] : [];
  });
  return rememberedMentions(
    session,
    followupDraft(candidates),
    seed.mentions,
    seed.channelId,
  );
}

/** Whether the evidence classifying a message's tagged keys has settled: the
 * agent inventory is complete and every key has a profile or an identity. A
 * seed taken earlier may name a subset of the agents, so a composer keeps it
 * provisional until then. */
export function seedEvidenceSettled(
  session: ComposerSession,
  seed: Pick<ChannelMessage, "mentions">,
): boolean {
  const choices = session.agentChoices.snapshot();
  if (!choices.complete) return false;
  const profiles = session.profiles.snapshot();
  return seed.mentions.every(
    (pubkey) =>
      profiles.has(pubkey) ||
      choices.identities.some((agent) => agent.pubkey === pubkey),
  );
}

/** The viewer's latest top-level message in a channel window: the seed for a
 * channel, Huddle, DM or Solo composer. Replies seed their thread instead, and
 * the Huddle and membership rows the viewer signs are not messages. */
export function latestOwnMessage(
  viewer: string,
  rows: readonly ChannelMessage[],
): ChannelMessage | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (
      row &&
      row.authorId === viewer &&
      !row.threadRootId &&
      !row.huddle &&
      !row.membership
    )
      return row;
  }
}

/** Who a Solo chat's toolbar holds before it has an audience, whatever the
 * remember-agents preference says. Waits for complete agent choices.
 *
 * Every agent the viewer's latest top-level message in the loaded window
 * tagged that can still be tagged. Without one: the main agent if it is a
 * member; else the first member agent that runs on this computer; else all the
 * chat's usable agent members; else the main agent. Until the main agent is
 * known (`mainKnown`), only the history seeds, so no fallback stands in for
 * a main agent still being read. */
export function seedAgents(
  session: ComposerSession,
  channelId: string,
  rows: readonly ChannelMessage[],
  admits: (pubkey: string) => boolean,
  main?: string,
  mainKnown = true,
): readonly string[] {
  const choices = session.agentChoices.snapshot();
  if (!choices.complete) return [];
  const agents = knownAgentPubkeys(session.profiles.snapshot(), choices);
  const usable = (key: string) => agents.has(key) && admits(key);
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (!row || row.authorId !== session.viewer || row.threadRootId) continue;
    const tagged = [...new Set(row.mentions.filter(usable))];
    if (tagged.length) return tagged;
  }
  if (!mainKnown) return [];
  const members = (
    session.channels.list().channels.find((item) => item.id === channelId)
      ?.members ?? []
  ).filter(usable);
  const mainMember = members.find((key) => key === main);
  if (mainMember) return [mainMember];
  const local = choices.selectable.find(
    (choice) => choice.managed && members.includes(choice.pubkey),
  );
  if (local) return [local.pubkey];
  if (members.length) return members;
  return main && admits(main) ? [main] : [];
}

/** A one-to-one DM's other member. Its every message already reaches them
 * (an agent partner is tagged on send), so no chip is remembered for them. */
function dmPartner(session: ComposerSession, channelId: string) {
  const channel = session.channels
    .list()
    .channels.find((item) => item.id === channelId);
  if (channel?.channelType !== "dm") return undefined;
  const others = (channel.participants ?? []).filter(
    (pubkey) => pubkey !== session.viewer,
  );
  return others.length === 1 ? others[0] : undefined;
}
