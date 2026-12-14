import { expect, it } from "vitest";
import { mentionDraft } from "../messages/mention-draft";
import { withLeadingMentions } from "./carry-draft";

const agent = "a".repeat(64),
  person = "b".repeat(64),
  other = "c".repeat(64);

it("a pill agent survives Open DM as a mention the DM composer restores", () => {
  const draft = {
    text: "@Pat can you check this",
    recipients: [{ pubkey: person, name: "Pat", start: 0, end: 4 }],
  };
  const carried = withLeadingMentions(draft, [
    { pubkey: agent, name: "Scout", agent: true },
  ]);
  expect(carried.text).toBe("@Scout @Pat can you check this");
  // As stored and read back by the DM's composer: every mention still holds.
  expect(mentionDraft(JSON.parse(JSON.stringify(carried))).recipients).toEqual([
    { pubkey: agent, name: "Scout", start: 0, end: 6, agent: true },
    { pubkey: person, name: "Pat", start: 7, end: 11 },
  ]);
});

it("an agent already in the text isn't mentioned twice", () => {
  const draft = {
    text: "@Scout hi",
    recipients: [{ pubkey: agent, name: "Scout", start: 0, end: 6 }],
  };
  expect(withLeadingMentions(draft, [{ pubkey: agent, name: "Scout" }])).toBe(
    draft,
  );
  const two = withLeadingMentions({ text: "hi", recipients: [] }, [
    { pubkey: agent, name: "Scout" },
    { pubkey: other, name: "Wren" },
    { pubkey: agent, name: "Scout" },
  ]);
  expect(two.text).toBe("@Scout @Wren hi");
  expect(mentionDraft(two).recipients.map((item) => item.pubkey)).toEqual([
    agent,
    other,
  ]);
});
