import { expect, it } from "vitest";
import { protectionNotice } from "./plugin-protection";

it("names everything a plugin protects in its delete confirmation", () => {
  expect(protectionNotice([])).toBe("");
  expect(protectionNotice(["new agents"])).toBe(
    " It protects new agents. Deleting it removes their protection, so they run without security checks.",
  );
  expect(protectionNotice(["Worker", "Scout", "new agents"])).toContain(
    "It protects Worker, Scout and new agents.",
  );
});
