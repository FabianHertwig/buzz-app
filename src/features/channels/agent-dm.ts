import type { ChannelSummary } from "../relay/contracts";
type TeamLike = Readonly<{
  id: string;
  name: string;
  members: readonly string[];
}>;

/** Why a person can't be added to an agent conversation. */
export const AGENT_DM_PEOPLE =
  "Only you and your agents are here. To bring people in, ask an agent to start a channel.";

/** The team an agent DM is named by: the largest team whose every agent is
 * in it, and the agents beyond that team in DM order. Undefined when no team
 * is wholly in it, or two equally large ones are. */
export function dmTeamLabel<Team extends TeamLike>(
  participants: readonly string[],
  viewer: string,
  teams: readonly Team[],
): { team: Team; extras: readonly string[] } | undefined {
  const rest = participants.filter((pubkey) => pubkey !== viewer);
  const present = new Set(rest);
  const whole = teams
    .filter(
      (team) =>
        team.members.length > 0 &&
        team.members.every((member) => present.has(member)),
    )
    .sort((a, b) => b.members.length - a.members.length);
  const [team, next] = whole;
  if (!team || next?.members.length === team.members.length) return undefined;
  const inTeam = new Set(team.members);
  return { team, extras: rest.filter((pubkey) => !inTeam.has(pubkey)) };
}

/** A DM row's name for a team: "Spy Kids", or "Spy Kids, Rivet" with the
 * agents tagged in beyond the team. */
export const teamDmName = (
  label: { team: TeamLike; extras: readonly string[] },
  name: (pubkey: string) => string,
) => [label.team.name, ...label.extras.map(name)].join(", ");

/** The DM a team's conversation lives in: the relay picks the DM of exactly
 * these agents and the viewer, creating it when there is none. */
export const openTeamDm = (
  directMessages: Readonly<{
    open(
      pubkeys: readonly string[],
      signal: AbortSignal,
      includeHistory?: boolean,
    ): Promise<string>;
  }>,
  team: TeamLike,
  signal: AbortSignal,
) => directMessages.open(team.members, signal, true);

/** Agents rows for the viewer's agents and teams that have no DM yet, so
 * each has a way in before the first chat. Not conversations: a row's id is
 * local, and its first send opens the DM. */
export function agentRosterRows(
  agents: readonly Readonly<{ pubkey: string; name: string }>[],
  teams: readonly TeamLike[],
  channels: readonly ChannelSummary[],
  viewer: string,
): ChannelSummary[] {
  const key = (members: readonly string[]) =>
    [...new Set(members.filter((pubkey) => pubkey !== viewer))]
      .sort()
      .join(",");
  const existing = new Set(
    channels
      .filter((channel) => channel.channelType === "dm" && !channel.archived)
      .map((channel) => key(channel.participants ?? [])),
  );
  const rows = [
    ...agents.map((agent) => ({
      id: `agent-roster:${agent.pubkey}`,
      name: agent.name,
      members: [agent.pubkey],
    })),
    ...teams.map((team) => ({
      id: `agent-roster:team:${team.id}`,
      name: team.name,
      members: team.members,
    })),
  ];
  const seen = new Set<string>();
  return rows.flatMap(({ id, name, members }) => {
    const set = key(members);
    // A DM holds at most eight others: a bigger team could never open one.
    if (!set || existing.has(set) || seen.has(set)) return [];
    if (set.split(",").length > 8) return [];
    seen.add(set);
    const participants = set.split(",");
    return [
      {
        id,
        name,
        channelType: "dm" as const,
        participants,
        agentDm: true as const,
        agentRoster: participants,
      },
    ];
  });
}

export const isAgentRosterId = (id: string) => id.startsWith("agent-roster:");

/** View-state key for an Agents row's ask to show its agent's profile. */
export const AGENT_PROFILE_REQUEST = "agent-profile-request";
export function agentProfileRequest(raw: string) {
  try {
    const value = JSON.parse(raw) as unknown;
    if (
      value &&
      typeof value === "object" &&
      typeof (value as { channelId?: unknown }).channelId === "string" &&
      typeof (value as { agent?: unknown }).agent === "string"
    )
      return value as { channelId: string; agent: string; at: number };
  } catch {}
  return undefined;
}
