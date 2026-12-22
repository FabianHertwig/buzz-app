import { expect, test } from "vitest";
import { followsQuery } from "../src/features/relay/activity-api.ts";
import { followsReadPath } from "./activity-api.mjs";

test("the follows read is signed only in the form the app sends", () => {
  const search = followsQuery(412).slice("/me/follows".length);
  expect(followsReadPath(search)).toBe(
    "/buzz/v1/me/follows?after=412&limit=500",
  );
  for (const refused of [
    "",
    "?after=1",
    "?after=-1&limit=5",
    "?after=1&limit=501",
    "?after=1&limit=5&limit=5",
    "?after=1%2F..&limit=5",
  ])
    expect(followsReadPath(refused)).toBeUndefined();
});
