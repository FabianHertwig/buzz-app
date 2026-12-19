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
