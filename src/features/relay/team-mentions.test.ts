import { expect, it } from "vitest";
import {
  readTeamMentions,
  TEAM_MENTION_TAG,
  teamMentionTags,
} from "./team-mentions";

const [ann, bo, cy] = ["a", "b", "c"].map((c) => c.repeat(64)) as [
  string,
  string,
  string,
];

it("tags each team once with its name and members, and refuses one no reader keeps", () => {
  expect(
    teamMentionTags([
      { name: "Spy Kids", members: [ann, bo, ann] },
      { name: "Spy Kids", members: [cy] },
    ]),
  ).toEqual([[TEAM_MENTION_TAG, "Spy Kids", ann, bo]]);
  for (const team of [
    { name: "Crew", members: [] },
    { name: "Crew", members: ["bad"] },
    { name: " ", members: [ann] },
    { name: "Crew\n# Title", members: [ann] },
    {
      name: "Crew",
      members: Array.from({ length: 33 }, (_, i) =>
        i.toString(16).padStart(64, "0"),
      ),
    },
  ])
    expect(() => teamMentionTags([team])).toThrow();
});

it("reads only members the message also tags, and drops a team left with none or named twice", () => {
  expect(
    readTeamMentions([
      ["p", ann],
      ["mention", bo],
      [TEAM_MENTION_TAG, "Spy Kids", ann, bo, cy],
      [TEAM_MENTION_TAG, "Spy Kids", ann],
      [TEAM_MENTION_TAG, "Ghosts", cy],
      [TEAM_MENTION_TAG, "\u202eCrew", ann],
    ]),
  ).toEqual([{ name: "Spy Kids", members: [ann, bo] }]);
});
