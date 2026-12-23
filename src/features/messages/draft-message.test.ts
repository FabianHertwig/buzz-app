import { expect, it } from "vitest";
import { composerSchema, projectComposerDocument } from "./composer-document";
import { composerTokenText, type ComposerToken } from "./composer-token";
import { draftMessage } from "./draft-message";
import type { MentionDraft } from "./mention-draft";
import { MESSAGE_TOKENS_TAG } from "./message-tokens";
import { QUIET_LIMIT } from "./quiet-mentions";

const honey = "a".repeat(64);
const ada = "b".repeat(64);
const skill: ComposerToken = {
  kind: "skill",
  id: "/example/skills/review/SKILL.md",
  label: "review",
  target: honey,
};

it("gives a draft's body, who it notifies, who it only names and its skill tags", () => {
  const { document } = projectComposerDocument(
    composerSchema.nodes.doc.create(
      null,
      composerSchema.nodes.paragraph.create(null, [
        composerSchema.text("@Honey use "),
        composerSchema.nodes.token.create({
          source: composerTokenText(skill),
          semantic: skill,
        }),
        composerSchema.text(" for @Ada "),
      ]),
    ),
  ).draft;
  const text = "@Honey use $review for @Ada ";
  const message = draftMessage({
    text,
    recipients: [{ pubkey: honey, name: "Honey", start: 0, end: 6 }],
    quiet: [{ pubkey: ada, name: "Ada", start: 23, end: 27, quiet: true }],
    document,
  } as MentionDraft);

  expect(message).toEqual({
    text: "@Honey use $review for @Ada",
    mentions: [honey],
    references: [ada],
    tags: [[MESSAGE_TOKENS_TAG, JSON.stringify([skill])]],
  });
});

it("counts a name both tagged and quiet as a mention", () => {
  const span = { pubkey: honey, name: "Honey" };
  expect(
    draftMessage({
      text: "@Honey @Honey",
      recipients: [{ ...span, start: 0, end: 6 }],
      quiet: [{ ...span, start: 7, end: 13, quiet: true }],
    }),
  ).toMatchObject({ mentions: [honey], references: [] });
});

const people = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    pubkey: index.toString(16).padStart(64, "0"),
    name: "Ada",
    start: 0,
    end: 4,
  }));

it.each<[string, Partial<MentionDraft>, string]>([
  [
    "a forwarded message",
    {
      forward: {
        channelId: "channel",
        messageId: "c".repeat(64),
      } as unknown as NonNullable<MentionDraft["forward"]>,
    },
    "A forwarded message can only be sent from a composer.",
  ],
  [
    "a name still being looked up",
    { pending: [{ id: "1", name: "Honey", start: 0, end: 6 }] },
    "A name is still being looked up. Try sending again.",
  ],
  [
    "more than 32 recipients",
    { recipients: people(33) },
    "Choose at most 32 recipients",
  ],
  ["more than 32 quiet names", { quiet: people(33) }, QUIET_LIMIT],
])("refuses %s", (_, part, message) => {
  expect(() => draftMessage({ text: "@Ada", recipients: [], ...part })).toThrow(
    message,
  );
});
