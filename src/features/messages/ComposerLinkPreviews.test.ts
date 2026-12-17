import { describe, expect, it } from "vitest";
import { draftCards, draftLinkSource } from "./ComposerLinkPreviews";
import { previewCards } from "./preview-links";

type Text = { text: string; marks?: string[]; href?: string };

// "see " followed by each part; a part with `href` carries a link mark.
const draft = (...parts: Text[]) => {
  const content = [{ text: "see " }, ...parts].map(
    ({ text, marks = [], href }) => ({
      type: "text",
      text,
      marks: [
        ...marks.map((type) => ({ type })),
        ...(href ? [{ type: "link", attrs: { href } }] : []),
      ],
    }),
  );
  return {
    text: content.map((part) => part.text).join(""),
    document: {
      version: 1,
      content: {
        type: "doc",
        content: [{ type: "paragraph", content }],
      },
    },
  };
};

const cards = (value: ReturnType<typeof draft>) =>
  previewCards(draftLinkSource(value).text).map((card) => card.url);

const dismiss = (value: ReturnType<typeof draft>, url: string) => {
  const source = draftLinkSource(value);
  const from = source.text.indexOf("[link]");
  const end = source.text.indexOf(`${url})`) + url.length + 1;
  return source.edit({ start: from, end, text: `[link](<${url}>)` });
};

describe("draftLinkSource", () => {
  // A link label of an old address must not read as that address either.
  it.each([
    ["a spoiler's link", { marks: ["spoiler"], href: "https://example.com/b" }],
    ["a link Markdown can't write", { href: "buzz://plugin?id=beta&q=a b" }],
    ["literal text", { marks: ["literal"] }],
    ["code", { marks: ["code"] }],
  ])("gives %s no card", (_, part) => {
    expect(cards(draft({ text: "buzz://plugin?id=alpha", ...part }))).toEqual(
      [],
    );
  });

  it("gives an address that runs into hidden text no card", () => {
    const value = draft(
      { text: "https://" },
      { text: "docs", marks: ["code"] },
      { text: ".example.org/guide https://example.org/shown" },
    );
    expect(draftCards(draftLinkSource(value).text)).toEqual([
      { url: "https://example.org/shown", at: expect.any(Number) },
    ]);
  });

  it("gives a code block's text no card", () => {
    const text = "buzz://plugin?id=alpha";
    const value = {
      text,
      document: {
        version: 1,
        content: {
          type: "doc",
          content: [{ type: "code_block", content: [{ type: "text", text }] }],
        },
      },
    };
    expect(draftCards(draftLinkSource(value).text)).toEqual([]);
  });

  it("writes a dismissed link's plain label out literally", () => {
    const value = draft({
      text: "Read *this*",
      href: "https://example.com/a",
    });
    expect(dismiss(value, "https://example.com/a")).toEqual({
      start: 4,
      end: 15,
      text: "[Read \\*this\\*](<https://example.com/a>)",
    });
  });

  it.each([
    [
      "has formatting",
      [
        { text: "Read ", href: "https://example.com/a" },
        { text: "this", marks: ["bold"], href: "https://example.com/a" },
      ],
    ],
    [
      "follows formatting",
      [
        { text: "now", marks: ["bold"] },
        { text: "Read", href: "https://example.com/a" },
      ],
    ],
  ])("offers no dismiss for a link whose label %s", (_, parts) => {
    const value = draft(...parts);
    expect(draftCards(draftLinkSource(value).text)).toEqual([
      { url: "https://example.com/a" },
    ]);
  });
});
