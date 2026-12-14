import { expect, it } from "vitest";
import { threadReference } from "./thread-reference";

const root = "a".repeat(64);
const parent = "b".repeat(64);

it("names the root and parent of a marked reply, and nothing for a lone root", () => {
  const tags = [
    ["e", root.toUpperCase(), "", "root"],
    ["e", parent, "", "reply"],
  ];
  expect(threadReference({ tags })).toEqual({ rootId: root, parentId: parent });
  expect(threadReference({ tags })).toEqual({ rootId: root, parentId: parent });
  expect(threadReference({ tags: [["e", parent, "", "reply"]] })).toEqual({
    rootId: parent,
    parentId: parent,
  });
  expect(threadReference({ tags: [["e", root, "", "root"]] })).toBeUndefined();
  expect(
    threadReference({ tags: [["e", "short", "", "reply"]] }),
  ).toBeUndefined();
});
