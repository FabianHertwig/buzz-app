import { expect, it } from "vitest";
import { soloAudience } from "./recipients";

const viewer = "a".repeat(64),
  agent = "b".repeat(64),
  other = "c".repeat(64);

it("a draft that opens with a tag is for its tags; a later tag joins the toolbar", () => {
  const ada = { pubkey: agent, name: "Ada" };
  const bea = { pubkey: other, name: "Bea" };
  const named = (key: string) => key !== viewer;
  const tag = (who: typeof ada, start: number) => ({
    ...who,
    start,
    end: start + who.name.length + 1,
  });
  // Opening tags, after any whitespace, address only themselves.
  expect(
    soloAudience("@Bea hi", [tag(bea, 0)], [ada], named).recipients,
  ).toEqual([tag(bea, 0)]);
  expect(
    soloAudience("\n  @Bea hi", [tag(bea, 3)], [ada], named).opensWithTag,
  ).toBe(true);
  // Draft order need not be text order.
  expect(
    soloAudience("@Bea @Ada hi", [tag(ada, 5), tag(bea, 0)], [ada], named)
      .opensWithTag,
  ).toBe(true);
  // A later tag, even after a greeting, joins the toolbar's agents once.
  expect(
    soloAudience("hey @Bea", [tag(bea, 4)], [ada], named).recipients,
  ).toEqual([ada, tag(bea, 4)]);
  expect(
    soloAudience("hey @Ada", [tag(ada, 4)], [ada], named).recipients,
  ).toHaveLength(1);
  // A reference never opens the draft; it goes along with the toolbar.
  const reference = { pubkey: viewer, name: "Pat", start: 0, end: 4 };
  expect(soloAudience("@Pat said", [reference], [ada], named)).toEqual({
    opensWithTag: false,
    recipients: [ada, reference],
  });
  // No tags: the toolbar's agents.
  expect(soloAudience("hi", [], [ada], named).recipients).toEqual([ada]);
  expect(
    soloAudience(
      "@Crew hi",
      [{ ...reference, end: 5 }, tag(bea, 0)],
      [ada],
      named,
    ),
  ).toEqual({
    opensWithTag: true,
    recipients: [{ ...reference, end: 5 }, tag(bea, 0)],
  });
});
