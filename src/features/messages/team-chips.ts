import { profileKey } from "../profiles/target";
import type { ChannelMessage } from "../relay/contracts";
import type { TeamMention } from "../relay/team-mentions";
import { renderedProfileMentionParts } from "./profile-mentions";

type Part = ReturnType<typeof renderedProfileMentionParts>[number];
/** A run of bound mentions shown as one chip for `team`. `text` is still the
 * members' names as written, and `names` is what each was called there. */
export type TeamPart = Part & {
  team?: TeamMention;
  names?: Readonly<Record<string, string>>;
};

type Row = Partial<Pick<ChannelMessage, "teamMentions" | "attachmentSeams">>;
type Run = Readonly<{
  team: TeamMention;
  names: Readonly<Record<string, string>>;
  text: string;
  length: number;
}>;
/** The best way to show the parts from one on: its first run, at `at`, and
 * what the whole choice scores. */
type Choice = Readonly<{
  introduced: number;
  covered: number;
  chips: number;
  at?: number;
  run?: Run;
}>;
/** A composer holds at most 32 mentions, so no message it sends has more teams. */
const MAX_TEAMS = 32;

/** A message names each member of a team it tags; this shows a run of those
 * mentions as the team. The run is exactly the team's members, each once, with
 * one space between. Anything else stays separate mentions, so no one can be
 * shown under a team the text doesn't name them for.
 *
 * Teams can share members, so runs are first read as a composer writes them,
 * members in the tag's order. Only a team with no such run may then take its
 * members in another order, from names no team has. */
export function collapseTeams(
  parts: readonly Part[],
  row: Row,
): readonly TeamPart[] {
  const teams = (row.teamMentions ?? []).slice(0, MAX_TEAMS);
  if (!teams.length) return parts;
  // A long message names the same few people many times: decode each once.
  const decoded = new Map<string, string | undefined>();
  const keyOf = ({ target }: Part) => {
    if (target && !decoded.has(target)) decoded.set(target, profileKey(target));
    return target && decoded.get(target);
  };
  const written = showRuns(parts, teams, row, keyOf, true);
  const shown = new Set(written.map((part) => part.team));
  const rest = teams.filter((team) => !shown.has(team));
  return rest.length ? showRuns(written, rest, row, keyOf, false) : written;
}

/** `parts` with runs of `teams` as chips. Where runs overlap, the choice is the
 * one a composer most likely wrote: the most teams first shown in the order
 * they're tagged, then the most names in a team, then the fewest chips. */
function showRuns(
  parts: readonly TeamPart[],
  teams: readonly TeamMention[],
  row: Row,
  keyOf: (part: Part) => string | undefined,
  ordered: boolean,
): readonly TeamPart[] {
  const keys = parts.map(keyOf);
  // The teams, by place in `teams`, whose run can start with each member.
  const starts = new Map<string, number[]>();
  for (const [order, { members }] of teams.entries())
    for (const key of new Set(ordered ? members.slice(0, 1) : members))
      starts.set(key, [...(starts.get(key) ?? []), order]);
  const ends: number[] = [];
  for (const part of parts) ends.push((ends.at(-1) ?? 0) + part.text.length);
  const runsAt = (index: number) =>
    (starts.get(keys[index] ?? "") ?? []).flatMap(
      (order): (readonly [number, Run])[] => {
        const team = teams[order] as TeamMention;
        const names = runNames(parts, keys, index, team, ordered);
        if (!names) return [];
        const length = team.members.length * 2 - 1;
        const end = ends[index + length - 1] as number;
        const text = parts
          .slice(index, index + length)
          .map((part) => part.text)
          .join("");
        // Attachment removal must not join text the author wrote apart.
        return row.attachmentSeams?.some(
          (seam) => end - text.length < seam && seam < end,
        )
          ? []
          : [[order, { team, names, text, length }]];
      },
    );

  // From the end back: the best choice for each part, by how far into `teams`
  // the ones already shown reach.
  const best: (readonly Choice[])[] = [];
  best[parts.length] = Array.from({ length: teams.length + 1 }, () => ({
    introduced: 0,
    covered: 0,
    chips: 0,
  }));
  for (let index = parts.length - 1; index >= 0; index--) {
    const later = best[index + 1] as readonly Choice[];
    const runs = runsAt(index);
    best[index] = runs.length
      ? later.map((skip, reached) => {
          let choice: Choice | undefined;
          for (const [order, run] of runs) {
            const next = best[index + run.length]?.[
              Math.max(reached, order + 1)
            ] as Choice;
            const taken = {
              introduced: next.introduced + (order >= reached ? 1 : 0),
              covered: next.covered + run.team.members.length,
              chips: next.chips + 1,
              at: index,
              run,
            };
            if (!choice || beats(taken, choice)) choice = taken;
          }
          return choice && !beats(skip, choice) ? choice : skip;
        })
      : later;
  }

  const shown: TeamPart[] = [];
  let index = 0;
  let reached = 0;
  for (;;) {
    const choice = best[index]?.[reached];
    if (choice?.at === undefined || !choice.run) break;
    const { at, run } = choice;
    const { team, names, text, length } = run;
    shown.push(...parts.slice(index, at), { text, team, names });
    index = at + length;
    reached = Math.max(reached, teams.indexOf(team) + 1);
  }
  return [...shown, ...parts.slice(index)];
}

const beats = (a: Choice, b: Choice) =>
  (a.introduced - b.introduced || a.covered - b.covered || b.chips - a.chips) >
  0;

/** What the parts from `start` on call each member of `team`, when they name
 * exactly them. */
function runNames(
  parts: readonly Part[],
  keys: readonly (string | undefined)[],
  start: number,
  team: TeamMention,
  ordered: boolean,
) {
  const length = team.members.length * 2 - 1;
  if (start + length > parts.length) return;
  const names = new Map<string, string>();
  for (let index = 0; index < length; index++) {
    const { text, target } = parts[start + index] as Part;
    if (index % 2) {
      if (target || text !== " ") return;
      continue;
    }
    const key = keys[start + index];
    if (
      !key ||
      names.has(key) ||
      (ordered ? team.members[index / 2] !== key : !team.members.includes(key))
    )
      return;
    names.set(key, text.slice(1).replace(/ \([0-9a-f]{64}\)$/i, ""));
  }
  return Object.fromEntries(names);
}

/** `row`'s Markdown with each team it shows written as `@` and the team's name,
 * for text that can't hold a chip. A team with a member these names don't
 * include stays as written. */
export function teamNamesText(
  row: Parameters<typeof renderedProfileMentionParts>[0] & Row,
  profiles: Parameters<typeof renderedProfileMentionParts>[1],
  agents?: Parameters<typeof renderedProfileMentionParts>[2],
) {
  if (!row.teamMentions?.length) return row.content;
  const parts = collapseTeams(
    renderedProfileMentionParts(row, profiles, agents),
    row,
  );
  if (!parts.some((part) => part.team)) return row.content;
  return parts
    .map(({ team, text }) =>
      // A name is text, never Markdown.
      team ? `@${team.name.replace(/[!-/:-?[-`{-~]/g, "\\$&")}` : text,
    )
    .join("");
}

/** A team chip in copied HTML: the team it is, for this app's paste to vet.
 * The HTML's text is its members' names, as a message says them. */
export const copiedTeam = (
  members: readonly Readonly<{ pubkey: string; name: string }>[],
  name: string,
) =>
  JSON.stringify({
    name,
    members: members.map(({ pubkey, name }) => ({ pubkey, name })),
  });
