import { profileKey } from "../profiles/target";
import type { ChannelMessage } from "../relay/contracts";
import type { TeamMention } from "../relay/team-mentions";
import type { renderedProfileMentionParts } from "./profile-mentions";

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
  const written = showRuns(parts, teams, row, true);
  const shown = new Set(written.map((part) => part.team));
  const rest = teams.filter((team) => !shown.has(team));
  return rest.length ? showRuns(written, rest, row, false) : written;
}

/** `parts` with runs of `teams` as chips. Where runs overlap, the choice is the
 * one a composer most likely wrote: the most teams first shown in the order
 * they're tagged, then the most names in a team, then the fewest chips. */
function showRuns(
  parts: readonly TeamPart[],
  teams: readonly TeamMention[],
  row: Row,
  ordered: boolean,
): readonly TeamPart[] {
  const ends: number[] = [];
  for (const part of parts) ends.push((ends.at(-1) ?? 0) + part.text.length);
  const runsAt = (index: number) =>
    parts[index]?.target
      ? teams.map((team): Run | undefined => {
          const run = parts.slice(index, index + team.members.length * 2 - 1);
          const names = runNames(run, team, ordered);
          if (!names) return undefined;
          const end = ends[index + run.length - 1] as number;
          const text = run.map((part) => part.text).join("");
          // Attachment removal must not join text the author wrote apart.
          return row.attachmentSeams?.some(
            (seam) => end - text.length < seam && seam < end,
          )
            ? undefined
            : { team, names, text, length: run.length };
        })
      : [];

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
    best[index] = runs.some(Boolean)
      ? later.map((skip, reached) => {
          let choice: Choice | undefined;
          for (const [order, run] of runs.entries()) {
            if (!run) continue;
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

/** What `run` calls each member of `team`, when it names exactly them. */
function runNames(run: readonly Part[], team: TeamMention, ordered: boolean) {
  if (run.length < team.members.length * 2 - 1) return;
  const names = new Map<string, string>();
  for (const [index, { text, target }] of run.entries()) {
    if (index % 2) {
      if (target || text !== " ") return;
      continue;
    }
    const key = target && profileKey(target);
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
