// @vitest-environment jsdom
import { expect, it } from "vitest";
import { exactAudience } from "./ShareCopy";
import type { ChannelSummary } from "../../features/relay/contracts";

it("queues copied text only for a confirmed private chat with the exact reviewed roster", () => {
  const chat: ChannelSummary = {
    id: "copy",
    name: "Note",
    visibility: "private",
    members: ["a", "me", "b"],
  };
  const allowed = (changes: Partial<ChannelSummary>) =>
    exactAudience({ ...chat, ...changes }, "copy", "me", ["a", "b"]);
  expect(allowed({})).toBe(true);
  for (const change of [
    { id: "source" },
    { visibility: "public" },
    { cached: true },
    { metadataCached: true },
    { pending: true },
    { archived: true },
    { readOnly: true },
    { members: ["a", "b"] },
    { members: ["me", "a", "a"] },
    { members: ["me", "a", "b", "c"] },
    { members: ["me", "a", "c"] },
  ] as const)
    expect(allowed(change)).toBe(false);
  expect(exactAudience({ ...chat, members: ["me"] }, "copy", "me", [])).toBe(
    false,
  );
});
