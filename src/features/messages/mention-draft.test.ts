import { expect, it } from "vitest";
import {
  addressingOnly,
  authoredDraft,
  hasDraftContent,
  legacyFollowupDraft,
  mentionDraft,
  savedDraft,
  followupDraft,
  draftTeams,
} from "./mention-draft";
import { readByEarlierBuild, typedDraft } from "./composer-testing";
import { composerMarkdown } from "./composer-markdown";
import {
  composerSchema as schema,
  projectComposerDocument,
} from "./composer-document";
const first = { pubkey: "a".repeat(64), name: "Honey", start: 0, end: 6 };
const second = { pubkey: "b".repeat(64), name: "Honey", start: 7, end: 13 };
it("punctuation, quotes and inline Markdown delimiters end a mention as the timeline binds it, but an underscore or a mark extends the name", () => {
  for (const text of [
    "**@Honey**",
    "~~@Honey~~",
    "`@Honey`",
    "*@Honey*",
    "@Honey's",
    "@Honey’s",
    '"@Honey"',
    "“@Honey”",
    "(@Honey)",
    "@Honey, @Honey. @Honey! @Honey? @Honey: @Honey;",
    "@Honey-bot",
    "@Honey/ops",
    "@Honey😀",
  ]) {
    const start = text.indexOf("@Honey");
    expect(
      mentionDraft({
        text,
        recipients: [{ ...first, start, end: start + 6 }],
      }).recipients,
      text,
    ).toEqual([{ ...first, start, end: start + 6 }]);
  }
  for (const text of ["_@Honey_", "@Honeys", "@Honey2", "@Honeý"]) {
    const start = text.indexOf("@Honey");
    expect(
      mentionDraft({
        text,
        recipients: [{ ...first, start, end: start + 6 }],
      }).recipients,
      text,
    ).toEqual([]);
  }
});

it("legacy prose and malformed persisted metadata never infer recipients", () => {
  expect(mentionDraft("@Honey").recipients).toEqual([]);
  for (const recipient of [
    { ...first, start: -1 },
    { ...first, pubkey: "invalid" },
    { ...first, end: 4 },
  ]) {
    expect(
      mentionDraft({ text: "@Honey", recipients: [recipient] }).recipients,
    ).toEqual([]);
  }
});

it("followup drafts deduplicate exact keys, preserve namesakes, and enforce draft bounds", () => {
  expect(followupDraft([first, second, first])).toEqual({
    text: "@Honey @Honey ",
    recipients: [first, second].map((item) => ({ ...item, seeded: true })),
  });
  const many = Array.from({ length: 33 }, (_, i) => ({
    pubkey: i.toString(16).padStart(64, "0"),
    name: `Agent ${i}`,
  }));
  expect(followupDraft(many).recipients).toHaveLength(32);
  expect(
    followupDraft([{ ...first, name: "x".repeat(15998) }, second]).text,
  ).toHaveLength(16000);
  expect(followupDraft([{ ...first, name: "x".repeat(15999) }])).toEqual({
    text: "",
    recipients: [],
  });
  expect(followupDraft([])).toEqual({ text: "", recipients: [] });
});

it("restores chat cards from drafts saved under the old sessionCards field", () => {
  const link = "[Chat: Fix](buzz://channel/chat-id)";
  expect(mentionDraft({ text: "hi", sessionCards: [link] }).chatCards).toEqual([
    link,
  ]);
  expect(
    mentionDraft({ text: "hi", chatCards: [link], sessionCards: ["x"] })
      .chatCards,
  ).toEqual([link]);
});
it("restores staged GIFs as lone image Markdown, at most ten", () => {
  const gif = (n: number) => `![Party ${n}](https://gif.test/${n}.gif)`;
  expect(
    mentionDraft({
      text: "hi",
      gifs: [gif(1), "prose ![x](https://gif.test/x.gif)", 7, gif(2)],
    }).gifs,
  ).toEqual([gif(1), gif(2)]);
  expect(
    mentionDraft({
      text: "",
      gifs: Array.from({ length: 12 }, (_, n) => gif(n)),
    }).gifs,
  ).toHaveLength(10);
  expect(mentionDraft({ text: "hi", gifs: [gif(1), gif(1)] }).gifs).toEqual([
    gif(1),
  ]);
  expect(mentionDraft({ text: "hi", gifs: [] })).not.toHaveProperty("gifs");
  // A staged GIF is content: a tag-only follow-up with one is not discarded.
  expect(
    legacyFollowupDraft({ ...followupDraft([first]), gifs: [gif(1)] }),
  ).toBe(false);
  expect(addressingOnly({ ...followupDraft([first]), gifs: [gif(1)] })).toBe(
    false,
  );
});
it("sends staged GIFs after the caption, as their own paragraphs", () => {
  expect(
    composerMarkdown({
      text: "look at this",
      recipients: [],
      gifs: ["![A](https://gif.test/a.gif)", "![B](https://gif.test/b.gif)"],
    }),
  ).toBe(
    "look at this\n\n![A](https://gif.test/a.gif)\n\n![B](https://gif.test/b.gif)",
  );
});
it("text, chat cards, GIFs or files are draft content; blank text alone is not", () => {
  const blank = mentionDraft({ text: "  ", recipients: [] });
  expect(hasDraftContent(blank)).toBe(false);
  expect(hasDraftContent({ ...blank, chatCards: ["card"] })).toBe(true);
  expect(hasDraftContent({ ...blank, gifs: ["gif"] })).toBe(true);
  expect(hasDraftContent(blank, 1)).toBe(true);
  // A typed tag is text the person put there; the editor saves it with its
  // snapshot.
  const typed = typedDraft(followupDraft([first]));
  expect(typed).toMatchObject({ text: "@Honey ", recipients: [first] });
  expect(hasDraftContent(typed)).toBe(true);
  expect(
    hasDraftContent(mentionDraft({ text: "@Honey", recipients: [] })),
  ).toBe(true);
  // The follow-up a release through preview.177.1 saved has no snapshot.
  expect(legacyFollowupDraft(followupDraft([first]))).toBe(true);
  expect(hasDraftContent(followupDraft([first]))).toBe(false);
  expect(hasDraftContent(followupDraft([first]), 1)).toBe(true);
  expect(legacyFollowupDraft(typed)).toBe(false);
  expect(
    legacyFollowupDraft(
      mentionDraft({ text: "@Honey hi", recipients: [first] }),
    ),
  ).toBe(false);
});
it("addressingOnly holds for selected tags with no prose or chat card", () => {
  const tags = mentionDraft({
    text: "@Honey @Honey ",
    recipients: [first, second],
  });
  expect(addressingOnly(tags)).toBe(true);
  expect(addressingOnly(followupDraft([first]))).toBe(true);
  expect(addressingOnly(mentionDraft({ text: "  ", recipients: [] }))).toBe(
    false,
  );
  // Typed @Name text without a selected identity is the person's prose.
  expect(addressingOnly(mentionDraft({ text: "@Honey", recipients: [] }))).toBe(
    false,
  );
  expect(
    addressingOnly(
      mentionDraft({ text: "@Honey @Honey hi", recipients: [first, second] }),
    ),
  ).toBe(false);
  expect(addressingOnly({ ...tags, chatCards: ["card"] })).toBe(false);
  const quiet = mentionDraft({
    text: "@Honey ",
    recipients: [],
    quiet: [{ ...first, quiet: true }],
  });
  expect(addressingOnly(quiet)).toBe(false);
  expect(legacyFollowupDraft(quiet)).toBe(false);
  expect(hasDraftContent(quiet)).toBe(true);
});

it("keeps quiet references separate from automatic and explicit recipients on restore", () => {
  const third = { pubkey: "c".repeat(64), name: "Cam", start: 14, end: 18 };
  const restored = mentionDraft({
    text: "@Honey @Honey @Cam note",
    recipients: [
      { ...first, automatic: true },
      { ...second, explicit: true },
      { ...third, quiet: true },
    ],
    quiet: [{ ...third, quiet: true, automatic: true }],
  });
  expect(restored.recipients).toEqual([
    { ...first, automatic: true },
    { ...second, explicit: true },
  ]);
  expect(restored.quiet).toEqual([{ ...third, quiet: true }]);
  expect(addressingOnly(restored)).toBe(false);
  expect(legacyFollowupDraft(restored)).toBe(false);
});
it("sends chips of different keys sharing a name as `@Name (<hex>)`, others bare", () => {
  const other = { pubkey: "C".repeat(64), name: "Other", start: 14, end: 20 };
  const draft = typedDraft(
    mentionDraft({
      text: "@Honey @Honey @Other hi",
      recipients: [first, second, other],
    }),
  );
  expect(composerMarkdown(draft)).toBe(
    `@Honey (${"a".repeat(64)}) @Honey (${"b".repeat(64)}) @Other hi`,
  );
  // A chip the timeline cannot bind stays as typed; its namesake in prose is
  // still qualified, since both keys are signed.
  expect(
    composerMarkdown(
      typedDraft(
        mentionDraft({
          text: "@Honey `@Honey`",
          recipients: [first, { ...second, start: 8, end: 14 }],
        }),
      ),
    ),
  ).toBe(`@Honey (${"a".repeat(64)}) \`@Honey\``);
  // Names differing only in case collide; each keeps its own spelling.
  expect(
    composerMarkdown(
      typedDraft(
        mentionDraft({
          text: "@Honey @honey",
          recipients: [first, { ...second, name: "honey" }],
        }),
      ),
    ),
  ).toBe(`@Honey (${"a".repeat(64)}) @honey (${"b".repeat(64)})`);
  // One key under a name, even twice, stays bare.
  expect(
    composerMarkdown(
      typedDraft(
        mentionDraft({
          text: "@Honey @Honey",
          recipients: [first, { ...first, start: 7, end: 13 }],
        }),
      ),
    ),
  ).toBe("@Honey @Honey");
  // A chip edited as text keeps its recipient mark; the run is qualified once.
  const marked = (person: typeof first | typeof second, bold = false) =>
    schema.text(`@${person.name}`, [
      schema.marks.recipient.create(person),
      ...(bold ? [schema.marks.bold.create()] : []),
    ]);
  const text = schema.nodes.paragraph.create(null, [
    marked(first),
    schema.text(" "),
    marked(second, true),
  ]);
  expect(
    composerMarkdown(
      projectComposerDocument(schema.nodes.doc.create(null, text)).draft,
    ),
  ).toBe(`@Honey (${"a".repeat(64)}) **@Honey (${"b".repeat(64)})**`);
  const coded = schema.nodes.paragraph.create(null, [
    marked(first),
    schema.text(" "),
    schema.text("@Honey", [
      schema.marks.recipient.create(second),
      schema.marks.code.create(),
    ]),
  ]);
  expect(
    composerMarkdown(
      projectComposerDocument(schema.nodes.doc.create(null, coded)).draft,
    ),
  ).toBe(`@Honey (${"a".repeat(64)}) \`@Honey\``);
});

it("keeps a saved draft's row of plugin chips, each once, and counts it as content", () => {
  const plan = {
    kind: "plugin",
    id: "plan",
    label: "Plan",
    owner: "example/plans",
    items: [{ id: "i", text: "Ship" }],
  };
  const read = mentionDraft({
    text: "",
    recipients: [],
    chips: [
      plan,
      { ...plan, label: "Again" },
      { kind: "folder", id: "/a", label: "a" },
      { ...plan, id: "bad", owner: "" },
    ],
  });
  expect(read.chips).toEqual([plan]);
  expect(hasDraftContent(read)).toBe(true);
  expect(addressingOnly({ ...read, recipients: [] })).toBe(false);
  expect(
    mentionDraft({ text: "", recipients: [], chips: [] }),
  ).not.toHaveProperty("chips");
});

it("a plugin chip keeps a draft whose only tags are suggested, through a save", () => {
  const plan = {
    kind: "plugin" as const,
    id: "plan",
    label: "Plan",
    owner: "test/fixture",
  };
  const draft = mentionDraft({
    text: "@Honey ",
    recipients: [{ ...first, automatic: true }],
    chips: [plan],
  });
  const saved = savedDraft(draft);
  expect(saved).toMatchObject({ text: "@Honey ", recipients: [] });
  expect(authoredDraft(saved)).toBe(true);
  expect(mentionDraft(JSON.parse(JSON.stringify(saved)))).toEqual(draft);
});

it("a team chip saves each member once, restores as one chip, and an older build reads member chips", () => {
  const members = Array.from({ length: 32 }, (_, i) => ({
    pubkey: i.toString(16).padStart(2, "0").repeat(32),
    name: `Agent ${i}`,
    explicit: true as const,
  }));
  const saved = mentionDraft(
    JSON.parse(
      JSON.stringify(
        typedDraft({
          text: "@Agent 0 Crew hi",
          recipients: members.map((person) => ({
            ...person,
            team: "Agent 0 Crew",
            start: 0,
            end: 13,
          })),
        }),
      ),
    ),
  );
  expect(saved.text).toBe("@Agent 0 Crew hi");
  expect(saved.recipients).toEqual(
    members.map((person) => ({
      ...person,
      team: "Agent 0 Crew",
      start: 0,
      end: 13,
    })),
  );
  expect(draftTeams(saved)).toEqual([
    { name: "Agent 0 Crew", members: members.map((m) => m.pubkey) },
  ]);
  // The saved document names each member once, not the list per member.
  const stored = JSON.stringify(saved.document);
  for (const { pubkey } of members)
    expect(stored.split(pubkey).length - 1).toBe(1);
  // A build without team chips drops the attribute it doesn't know and
  // reads each member's own chip, each still picked.
  const older = schema.nodeFromJSON(
    JSON.parse(stored, (key, value) => (key === "team" ? undefined : value))
      .content,
  );
  const read = projectComposerDocument(older).draft;
  expect(read.recipients.map(({ pubkey, name }) => [pubkey, name])).toEqual(
    members.map(({ pubkey, name }) => [pubkey, name]),
  );
  expect(read.recipients.every((person) => person.explicit)).toBe(true);
});

const reread = (saved: unknown) =>
  mentionDraft(JSON.parse(JSON.stringify(saved)));
it.each([
  ["a GIF", { gifs: ["![A](https://gif.test/a.gif)"] }],
  ["a chat", { chatCards: ["[Chat: Plans](buzz://channel/plans)"] }],
  [
    "a forward",
    {
      forward: {
        version: 1 as const,
        origin: "https://another.example",
        channelId: "private",
        id: "c".repeat(64),
      },
    },
  ],
])(
  "saves the suggested tag left after a send beside %s so only this build notifies it",
  (_kind, added) => {
    const left = followupDraft([{ ...first, automatic: true }]);
    const draft = mentionDraft({ ...left, ...added });
    expect(draft).toMatchObject(added);
    expect(draft.document).toBeUndefined();
    const saved = savedDraft(draft);
    expect(reread(saved)).toEqual(draft);
    const earlier = readByEarlierBuild(saved);
    expect(earlier).toMatchObject({
      text: draft.text,
      recipients: [],
      ...added,
    });
    // The saved document doesn't make a set's own tag the viewer's draft.
    const {
      gifs: _gifs,
      chatCards: _cards,
      forward: _forward,
      ...rest
    } = reread(saved);
    expect(rest).toEqual(left);
    expect(authoredDraft(rest)).toBe(false);
    expect(savedDraft(rest)).toEqual({ text: "", recipients: [] });
  },
);
it("saves tags from the viewer or the history as they are, beside a suggested one", () => {
  const gifs = ["![A](https://gif.test/a.gif)"];
  const chosen = { ...followupDraft([first]), gifs };
  expect(savedDraft(chosen)).toBe(chosen);
  const bea = { pubkey: "c".repeat(64), name: "Bea" };
  const both = {
    ...followupDraft([{ ...first, automatic: true }, bea]),
    gifs,
  };
  expect(reread(savedDraft(both))).toEqual(both);
  expect(
    readByEarlierBuild(savedDraft(both)).recipients.map(({ name }) => name),
  ).toEqual(["Bea"]);
});
