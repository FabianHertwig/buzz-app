import { expect, it } from "vitest";
import { composerTokenText, type ComposerToken } from "./composer-token";
import {
  composerSigning,
  distinctTokens,
  draftTokens,
  keptMessageTokenTags,
  MESSAGE_TOKENS_TAG,
  MESSAGE_TOKENS_TEXT_TAG,
  messageTokenTags,
  readMessageTokens,
  signMessageTokens,
  signedMessageTokenTags,
  tokensTextDigest,
} from "./message-tokens";
import { scanMarkdown } from "../relay/message-content";
import { teamMentionTags } from "../relay/team-mentions";
import { byteSize, OUTBOX_INPUT_MAX_BYTES } from "../relay/budget";
import {
  composerChips,
  composerSchema,
  projectComposerDocument,
  readComposerSnapshot,
} from "./composer-document";
import { composerMarkdown } from "./composer-markdown";

const folder: ComposerToken = {
  kind: "folder",
  id: "/example/repos/buzz-app",
  label: "buzz-app",
};
const skill: ComposerToken = {
  kind: "skill",
  id: "/example/skills/review/SKILL.md",
  label: "review",
  target: "a".repeat(64),
};

it("sends a skill as `$name` and a folder as its path, literally and in authored order", () => {
  const atom = (semantic: ComposerToken) =>
    composerSchema.nodes.token.create({
      source: composerTokenText(semantic),
      semantic,
    });
  const draft = projectComposerDocument(
    composerSchema.nodes.doc.create(
      null,
      composerSchema.nodes.paragraph.create(null, [
        composerSchema.text("Use "),
        atom(skill),
        composerSchema.text(" in "),
        atom(folder),
      ]),
    ),
  ).draft;
  expect(composerMarkdown(draft)).toBe(
    "Use $review in /example/repos/buzz-app",
  );
  expect(
    composerChips(readComposerSnapshot(draft.document)).map(
      ({ token }) => token,
    ),
  ).toEqual([skill, folder]);
});

it("serializes syntax-like chip text literally, including under rich formatting", () => {
  const id = "/example/@Other /run [link](https://example.com) `code` **bold**";
  const selected = { ...folder, id };
  const atom = composerSchema.nodes.token.create(
    { source: id, semantic: selected },
    null,
    [composerSchema.marks.bold.create()],
  );
  const output = composerMarkdown(
    projectComposerDocument(
      composerSchema.nodes.doc.create(
        null,
        composerSchema.nodes.paragraph.create(null, [
          composerSchema.text("Before "),
          atom,
          composerSchema.text(" after"),
        ]),
      ),
    ).draft,
  );
  expect(scanMarkdown(output).links).toEqual([]);
  expect(output).not.toContain("@Other");
  expect(output).toMatch(/^Before \*\*/);
  expect(output).toMatch(/\*\* after$/);
});

/** Read chips from tags no text binds, as messages from older builds carry. */
const readTags = (tags: string[][]) => readMessageTokens({ content: "", tags });

it("reads chips only while the text they were signed with is unchanged", () => {
  const content = "Use /notes";
  const signed = signMessageTokens([folder], () =>
    signedMessageTokenTags(content),
  );
  expect(signed).toEqual([
    ...messageTokenTags([folder]),
    [MESSAGE_TOKENS_TEXT_TAG, tokensTextDigest(content)],
  ]);
  expect(readMessageTokens({ content, tags: signed })).toEqual([folder]);
  // A build that edits the text but copies the tags, as a scheduled or queued
  // edit on an older build does, leaves the chips unbound.
  expect(readMessageTokens({ content: "Use it", tags: signed })).toEqual([]);
  // A second binding cannot vouch for different text.
  const extra = [MESSAGE_TOKENS_TEXT_TAG, tokensTextDigest("Use it")];
  expect(
    readMessageTokens({ content: "Use it", tags: [...signed, extra] }),
  ).toEqual([]);
  expect(readMessageTokens({ content, tags: [...signed, extra] })).toEqual([]);
  // Chips an older build signed without a binding still read.
  expect(readTags(messageTokenTags([folder]))).toEqual([folder]);
  expect(tokensTextDigest("é")).toBe(
    "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c",
  );
});

it("round-trips exact chips with extra metadata in one tag", () => {
  expect(messageTokenTags([])).toEqual([]);
  const extra = { ...folder, executionHost: "example-host" };
  const tags = messageTokenTags([extra, skill]);
  expect(tags.map(([name]) => name)).toEqual([MESSAGE_TOKENS_TAG]);
  expect(readTags(tags)).toEqual([extra, skill]);
  expect(readTags([["buzz-tokens-v2", "future bytes"]])).toEqual([]);
});

it("skips chips of kinds a newer build writes and keeps the rest", () => {
  const newer = {
    kind: "poll",
    id: "plan",
    label: "Launch plan",
    owner: "example/plans",
    items: [{ id: "i", text: "Ship it" }],
  };
  const tag = (tokens: unknown[]) => [
    [MESSAGE_TOKENS_TAG, JSON.stringify(tokens)],
  ];
  expect(readTags(tag([folder, newer, skill]))).toEqual([folder, skill]);
  expect(readTags(tag([newer]))).toEqual([]);
  // A misspelt known kind, or a newer chip without a chip's fields, is
  // malformed, not newer.
  for (const broken of [
    { ...folder, kind: "Folder" },
    { ...folder, kind: "" },
    { kind: "poll" },
    { ...newer, label: "" },
  ])
    expect(() => readTags(tag([folder, broken]))).toThrow();
  const saved = [folder, newer] as unknown as ComposerToken[];
  expect(messageTokenTags(saved)).toEqual(messageTokenTags([folder]));
  expect(messageTokenTags([newer] as unknown as ComposerToken[])).toEqual([]);
});

it("rejects duplicate tags or chips, malformed shapes and oversized payloads", () => {
  const tag = messageTokenTags([folder])[0];
  if (!tag) throw new Error("Missing tag");
  for (const tags of [
    [tag, tag],
    [[MESSAGE_TOKENS_TAG, "{bad"]],
    [[MESSAGE_TOKENS_TAG, "[]"]],
    [[MESSAGE_TOKENS_TAG, JSON.stringify([{ ...skill, target: "agent" }])]],
  ])
    expect(() => readTags(tags)).toThrow();
  expect(() => messageTokenTags([folder, folder])).toThrow("duplicate");
  const large = Array.from({ length: 3 }, (_, i) => ({
    ...folder,
    id: String(i),
    extra: "界".repeat(2300),
  }));
  expect(() => messageTokenTags(large)).toThrow("too large");
  expect(() =>
    readTags([[MESSAGE_TOKENS_TAG, JSON.stringify(large)]]),
  ).toThrow();
  expect(() =>
    messageTokenTags(
      Array.from({ length: 33 }, (_, i) => ({ ...folder, id: String(i) })),
    ),
  ).toThrow();
});

it("gives the chips being signed only to the first send inside it", () => {
  const seen: string[][][] = [];
  const id = signMessageTokens([folder], () => {
    seen.push(signedMessageTokenTags("Use /notes"));
    // A send an outbox subscriber makes meanwhile carries none.
    seen.push(signedMessageTokenTags("Other"));
    return "event";
  });
  expect(id).toBe("event");
  expect(seen).toEqual([
    [
      ...messageTokenTags([folder]),
      [MESSAGE_TOKENS_TEXT_TAG, tokensTextDigest("Use /notes")],
    ],
    [],
  ]);
  expect(signedMessageTokenTags("Use /notes")).toEqual([]);
  expect(() =>
    signMessageTokens([skill], () => {
      throw new Error("refused");
    }),
  ).toThrow("refused");
  // A refused send leaves nothing for the next one.
  expect(signedMessageTokenTags("Use /notes")).toEqual([]);
});

it("carries a plugin chip's label, owner and items in the tag", () => {
  const chip: ComposerToken = {
    kind: "plugin",
    id: "c1",
    label: "“to their passage”",
    owner: "genui:plan-review",
    items: [{ id: "i", text: "> to their passage\n\nTighten this." }],
  };
  expect(composerTokenText(chip)).toBe(chip.label);
  expect(readTags(messageTokenTags([chip]))).toEqual([chip]);
  // Two owners may use the same id; one owner may not.
  expect(() =>
    messageTokenTags([chip, { ...chip, owner: "other:accessory" }]),
  ).not.toThrow();
  expect(() => messageTokenTags([chip, { ...chip }])).toThrow();
  for (const bad of [
    { ...chip, owner: "" },
    { ...chip, owner: 1 },
    // Free-form hidden context was never released.
    { ...chip, context: "hidden" },
    { ...chip, items: [{ id: "i", text: "x".repeat(4097) }] },
    {
      ...chip,
      items: [
        { id: "i", text: "a" },
        { id: "i", text: "b" },
      ],
    },
    { ...chip, items: [{ id: "", text: "a" }] },
    { ...chip, items: [{ id: "i", text: 2 }] },
    // Bidi controls could reorder what a reader sees.
    { ...chip, items: [{ id: "i", text: "pay \u202eevil" }] },
    { ...chip, items: [{ id: "i", text: "isolate \u2067x\u2069" }] },
    {
      ...chip,
      items: Array.from({ length: 33 }, (_, i) => ({ id: `${i}`, text: "" })),
    },
  ])
    expect(() => messageTokenTags([bad as ComposerToken])).toThrow();
});

it("reads a chip whose item has fields a newer build adds, beside the chips it knows", () => {
  const newer = {
    kind: "plugin",
    id: "c1",
    label: "Plan",
    owner: "example/plans",
    items: [{ id: "i", text: "Ship it", added: { later: true } }],
  };
  const folder = { kind: "folder", id: "/notes", label: "notes" };
  const content = "Plan /notes";
  const read = readMessageTokens({
    content,
    tags: [["buzz-tokens-v1", JSON.stringify([newer, folder])]],
  });
  expect(read).toHaveLength(2);
  expect(read[1]).toEqual(folder);
  expect(read[0]?.kind === "plugin" && read[0].items?.[0]?.text).toBe(
    "Ship it",
  );
});

it("measures chips as the signed event holds them, and the text and chips together", () => {
  const quoted = (id: string, size: number): ComposerToken => ({
    kind: "plugin",
    id,
    label: id,
    owner: "example/plans",
    items: [{ id: "i", text: '"'.repeat(size) }],
  });
  // 2,100 quotes take 4,200 bytes in the tag and 8,400 in the event.
  expect(() => messageTokenTags([quoted("a", 2100)])).not.toThrow();
  expect(() =>
    messageTokenTags([quoted("a", 2100), quoted("b", 2100)]),
  ).toThrow("too large");
  const chip = quoted("a", 1000);
  expect(() => messageTokenTags([chip], "x".repeat(20_000))).not.toThrow();
  expect(() => messageTokenTags([chip], "x".repeat(26_000))).toThrow(
    "This message and its chips are too large to send together",
  );
});

it("keeps every one of a message's current chips through an edit, bound to the new text", () => {
  const plan: ComposerToken = {
    kind: "plugin",
    id: "plan",
    label: "Plan",
    owner: "example/plans",
    items: [{ id: "ship", text: "Ship it" }],
  };
  const notes: ComposerToken = {
    kind: "plugin",
    id: "notes",
    label: "Notes",
    owner: "example/plans",
  };
  const before = "Plan or Plan";
  const chips = {
    content: before,
    tags: [
      ...messageTokenTags([plan, notes]),
      [MESSAGE_TOKENS_TEXT_TAG, tokensTextDigest(before)],
    ],
  };
  // Said twice, or gone from the text: every chip stays, items and all.
  for (const after of ["<Plan> or Plan", "Nothing here"])
    expect(keptMessageTokenTags(after, chips)).toEqual([
      ...messageTokenTags([plan, notes]),
      [MESSAGE_TOKENS_TEXT_TAG, tokensTextDigest(after)],
    ]);
  // Chips no longer bound to their text are already gone.
  expect(
    keptMessageTokenTags("Plan", { ...chips, content: "Other text" }),
  ).toEqual([]);
  expect(keptMessageTokenTags("Plan", undefined)).toEqual([]);
});

it("tells whether a host composer is signing, even no chips", () => {
  expect(composerSigning()).toBe(false);
  expect(signMessageTokens([], composerSigning)).toBe(true);
  expect(composerSigning()).toBe(false);
});

it("signs a draft's text chips, then its row's plugin chips, each once", () => {
  const folder: ComposerToken = { kind: "folder", id: "/a", label: "a" };
  const plan: ComposerToken = {
    kind: "plugin",
    id: "plan",
    label: "Launch plan",
    owner: "example/plans",
  };
  // No text holds the row's chips; they come from the draft alone.
  expect(draftTokens({ chips: [plan] })).toEqual([plan]);
  expect(draftTokens({})).toEqual([]);
  expect(distinctTokens([folder, plan, { ...plan }, folder])).toEqual([
    folder,
    plan,
  ]);
  // Two owners may use the same id.
  const other = { ...plan, owner: "example/other" };
  expect(distinctTokens([plan, other])).toEqual([plan, other]);
});

it("signs a send's chips, bound to its text, beside its team tags, and a team alone without a binding", () => {
  const crew = { name: "Crew", members: ["a".repeat(64)] };
  const content = "Use /notes @Crew";
  expect(
    signMessageTokens([folder], () => signedMessageTokenTags(content), [crew]),
  ).toEqual([
    ...messageTokenTags([folder]),
    [MESSAGE_TOKENS_TEXT_TAG, tokensTextDigest(content)],
    ...teamMentionTags([crew]),
  ]);
  expect(
    signMessageTokens([], () => signedMessageTokenTags(content), [crew]),
  ).toEqual(teamMentionTags([crew]));
});

it("counts a team's tags when it checks that text and chips fit one message", () => {
  const crew = {
    name: "Crew",
    members: Array.from({ length: 32 }, (_, i) =>
      i.toString(16).padStart(2, "0").repeat(32),
    ),
  };
  const content = "x".repeat(OUTBOX_INPUT_MAX_BYTES - 5 * 1024);
  expect(() => messageTokenTags([folder], content)).not.toThrow();
  expect(() => messageTokenTags([folder], content, [crew])).toThrow(
    "too large to send together",
  );
  // What still passes with the team fits the outbox, tags and all.
  const fits = "x".repeat(OUTBOX_INPUT_MAX_BYTES - 9 * 1024);
  messageTokenTags([folder], fits, [crew]);
  const tags = signMessageTokens([folder], () => signedMessageTokenTags(fits), [
    crew,
  ]);
  expect(
    byteSize({
      kind: 9,
      content: fits,
      tags: [...tags, ...crew.members.map((key) => ["p", key])],
    }),
  ).toBeLessThan(OUTBOX_INPUT_MAX_BYTES);
});
