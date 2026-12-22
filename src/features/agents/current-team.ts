/** One of `teams` that a team tag still describes: the same name and exactly
 * the same members, in any order. A team renamed or changed since is none. */
export const currentTeam = <
  T extends Readonly<{ name: string; members: readonly string[] }>,
>(
  name: string,
  members: readonly string[],
  teams: readonly T[],
): T | undefined => {
  const tagged = new Set(members);
  return teams.find((team) => {
    const now = new Set(team.members);
    return (
      team.name === name &&
      now.size === tagged.size &&
      [...now].every((key) => tagged.has(key))
    );
  });
};
