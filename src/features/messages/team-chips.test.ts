import { expect, it } from "vitest";
import { profileTarget } from "../profiles/target";
import { renderedProfileMentionParts } from "./profile-mentions";
import { collapseTeams } from "./team-chips";

const mic = "a".repeat(64);
const ada = "b".repeat(64);
const bo = "c".repeat(64);
const profiles = new Map([
  [mic, { name: "Mic" }],
  [ada, { name: "Ada" }],
  [bo, { name: "Bo" }],
]);
const crew = { name: "Crew", members: [mic, ada] };

function shown(
  content: string,
  patch: Partial<Parameters<typeof renderedProfileMentionParts>[0]> &
    Parameters<typeof collapseTeams>[1] = {},
) {
  const row = {
    content,
    mentions: [mic, ada, bo],
    teamMentions: [crew],
    ...patch,
  };
  const parts = collapseTeams(renderedProfileMentionParts(row, profiles), row);
  expect(parts.map((part) => part.text).join("")).toBe(content);
  return parts.flatMap((part) =>
    part.team ? [part.team.name] : part.target ? [part.text] : [],
  );
}

it("shows a run of exactly the team's members, in any order, as the team", () => {
  expect(shown("Hi @Mic @Ada, look")).toEqual(["Crew"]);
  expect(shown("@Ada @Mic")).toEqual(["Crew"]);
  expect(shown(`@Mic (${mic}) @Ada`)).toEqual(["Crew"]);
  expect(shown("@Mic @Ada @Bo and @Mic")).toEqual(["Crew", "@Bo", "@Mic"]);
  // References count as the message naming someone, as recipients do.
  expect(
    shown("@Mic @Ada", { mentions: [mic], mentionReferences: [ada] }),
  ).toEqual(["Crew"]);
});

it.each([
  ["words between", "@Mic and @Ada", ["@Mic", "@Ada"]],
  ["a comma between", "@Mic, @Ada", ["@Mic", "@Ada"]],
  ["two spaces between", "@Mic  @Ada", ["@Mic", "@Ada"]],
  ["a new line between", "@Mic\n@Ada", ["@Mic", "@Ada"]],
  ["someone else between", "@Mic @Bo @Ada", ["@Mic", "@Bo", "@Ada"]],
  ["a missing member", "@Mic hi", ["@Mic"]],
  ["one member twice", "@Mic @Mic", ["@Mic", "@Mic"]],
  ["code", "`@Mic @Ada`", []],
])("keeps separate mentions with %s", (_, content, expected) => {
  expect(shown(content)).toEqual(expected);
});

it("keeps separate mentions when a member isn't tagged, the body is edited or an attachment was between", () => {
  expect(shown("@Mic @Ada", { mentions: [mic] })).toEqual(["@Mic"]);
  expect(shown("@Mic @Ada", { edited: true })).toEqual([]);
  expect(shown("@Mic @Ada", { attachmentSeams: [5] })).toEqual([
    "@Mic",
    "@Ada",
  ]);
});

it("prefers the larger team, and gives two teams of the same people a run each", () => {
  const all = { name: "All", members: [mic, ada, bo] };
  const pair = { name: "Pair", members: [ada, mic] };
  expect(
    shown("@Mic @Ada @Bo, @Mic @Ada", { teamMentions: [crew, all] }),
  ).toEqual(["All", "Crew"]);
  expect(shown("@Mic @Ada @Ada @Mic", { teamMentions: [crew, pair] })).toEqual([
    "Crew",
    "Pair",
  ]);
});

it("shows teams that share members as the chips they were sent from", () => {
  const duo = { name: "Duo", members: [bo, mic] };
  const all = { name: "All", members: [bo, mic, ada] };
  const twin = { name: "Twin", members: [mic, ada] };
  expect(
    shown("@Mic @Ada @Bo @Mic then @Bo @Mic @Ada", {
      teamMentions: [crew, duo, all],
    }),
  ).toEqual(["Crew", "Duo", "All"]);
  expect(
    shown("@Mic @Ada @Bo @Mic @Ada", { teamMentions: [crew, all] }),
  ).toEqual(["Crew", "All"]);
  // A person picked right after a team isn't pulled into a larger one.
  expect(
    shown("@Bo @Mic @Ada then @Bo @Mic @Ada", { teamMentions: [duo, all] }),
  ).toEqual(["Duo", "@Ada", "All"]);
  expect(shown("@Mic @Ada @Mic @Ada", { teamMentions: [crew, twin] })).toEqual([
    "Crew",
    "Twin",
  ]);
});

it("takes members in another order only from names no team has", () => {
  const duo = { name: "Duo", members: [bo, ada] };
  expect(shown("@Mic @Ada @Bo", { teamMentions: [duo, crew] })).toEqual([
    "Crew",
    "@Bo",
  ]);
  expect(shown("@Mic @Ada, @Ada @Bo", { teamMentions: [duo, crew] })).toEqual([
    "Crew",
    "Duo",
  ]);
});

it("changes nothing in a message without a team", () => {
  const parts = [{ text: "@Mic", target: profileTarget(mic) }];
  expect(collapseTeams(parts, {})).toBe(parts);
});
