import { expect, it } from "vitest";
import { currentTeam } from "./current-team";

it("finds the team a tag still describes: the same name and exactly the same members", () => {
  const crew = { name: "Crew", members: ["a", "b"] };
  const namesake = { name: "Crew", members: ["a", "c"] };
  const teams = [namesake, crew];
  expect(currentTeam("Crew", ["b", "a"], teams)).toBe(crew);
  expect(currentTeam("Boss", ["a", "b"], teams)).toBeUndefined();
  expect(currentTeam("Crew", ["a"], teams)).toBeUndefined();
  expect(currentTeam("Crew", ["a", "b", "c"], teams)).toBeUndefined();
});
