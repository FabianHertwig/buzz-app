import { expect, test } from "vitest";
import {
  followsQuery,
  UNREAD_MENTIONS_QUERY,
} from "../src/features/relay/activity-api.ts";
import { followsReadPath, mentionsReadPath } from "./activity-api.mjs";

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

test("the mentions read is signed only in the form the app sends", () => {
  const search = UNREAD_MENTIONS_QUERY.slice("/me/mentions".length);
  expect(mentionsReadPath(search)).toBe(
    "/buzz/v1/me/mentions?unread=true&limit=500",
  );
  for (const refused of ["", "?limit=500", `${search}&before=A`])
    expect(mentionsReadPath(refused)).toBeUndefined();
});
