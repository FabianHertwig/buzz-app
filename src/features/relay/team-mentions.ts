import { chipLabel } from "../messages/composer-token";

/** A saved team tagged as one chip: the body names each member and the message
 * tags them as usual, so a reader without this tag still shows who is
 * mentioned. Teams are private to their owner, so the tag carries the name and
 * who was tagged at send time, never a team id. */
export const TEAM_MENTION_TAG = "buzz:team";

export type TeamMention = Readonly<{
  name: string;
  members: readonly string[];
}>;

const HEX64 = /^[0-9a-f]{64}$/;

/** A team every reader keeps: a name a chip can hold and 1 to 32 members. */
export function isTeamMention(value: unknown): value is TeamMention {
  const { name, members } = (value ?? {}) as Partial<TeamMention>;
  if (!chipLabel(name) || !Array.isArray(members)) return false;
  const unique = new Set<unknown>(members);
  return (
    !!unique.size &&
    unique.size <= 32 &&
    [...unique].every((key) => typeof key === "string" && HEX64.test(key))
  );
}

/** `["buzz:team", name, ...members]` for each team, one per name. Throws on a
 * team no reader would keep, so a send never carries a tag that says less
 * than the composer showed. */
export function teamMentionTags(teams: readonly TeamMention[]): string[][] {
  const seen = new Set<string>();
  return teams.flatMap((team) => {
    const { name, members } = team;
    if (seen.has(name)) return [];
    seen.add(name);
    if (!isTeamMention(team))
      throw new Error(`The team @${name} can't be tagged. Pick it again.`);
    return [[TEAM_MENTION_TAG, name, ...new Set(members)]];
  });
}

/** Everyone a message names, notified (`p`) or not (`mention`). */
export const taggedKeys = (
  tags: readonly (readonly string[])[],
): readonly string[] => [
  ...new Set(
    tags.flatMap(([name, value]) =>
      (name === "p" || name === "mention") && value && HEX64.test(value)
        ? [value]
        : [],
    ),
  ),
];

/** The teams a message tags. A member counts only when the same message also
 * tags them with `p` or `mention`, so a team tag can't name anyone the message
 * didn't; a team left with none, or a second tag for a name, is dropped. */
export function readTeamMentions(
  tags: readonly (readonly string[])[],
): readonly TeamMention[] {
  const tagged = new Set(taggedKeys(tags));
  const teams = new Map<string, TeamMention>();
  for (const [kind, name, ...members] of tags) {
    if (kind !== TEAM_MENTION_TAG || !chipLabel(name) || teams.has(name))
      continue;
    const kept = [...new Set(members)].filter((key) => tagged.has(key));
    if (kept.length && kept.length <= 32)
      teams.set(name, Object.freeze({ name, members: Object.freeze(kept) }));
  }
  return [...teams.values()];
}
