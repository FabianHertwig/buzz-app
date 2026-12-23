import { describe, expect, it } from "vitest";
import { MAX_MARKDOWN_LENGTH } from "../relay/message-content";
import { prepareMarkdown, recentResults } from "./markdown-preparation";

describe("prepareMarkdown", () => {
  it("keeps ordinary content and returns immutable literal ranges", () => {
    const prepared = prepareMarkdown("before `code` after");
    expect(prepared).toMatchObject({
      kind: "markdown",
      content: "before `code` after",
    });
    if (prepared.kind !== "markdown") throw new Error("expected Markdown");
    expect(prepared.literalRanges).toEqual([{ start: 7, end: 13 }]);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(Object.isFrozen(prepared.literalRanges)).toBe(true);
    expect(Object.isFrozen(prepared.literalRanges[0])).toBe(true);
  });

  it("normalizes wrapped links outside literals and rescans normalized offsets", () => {
    const prepared = prepareMarkdown(
      "[Repository]\\([https://example.test](https://example.test)) and `[Literal]\\([https://example.test](https://example.test))`",
    );
    expect(prepared).toMatchObject({
      kind: "markdown",
      content:
        "[Repository](https://example.test) and `[Literal]\\([https://example.test](https://example.test))`",
    });
    if (prepared.kind !== "markdown") throw new Error("expected Markdown");
    expect(prepared.literalRanges).toEqual([
      { start: 0, end: 34 },
      { start: 39, end: prepared.content.length },
    ]);
  });

  it("preserves the signed body when normalization crosses the depth guard", () => {
    const content = `${"> ".repeat(98)}[label]\\(https://example.test\\)`;
    expect(prepareMarkdown(content)).toEqual({ kind: "plain", content });
  });

  it("falls back at both attacker-controlled boundaries", () => {
    expect(prepareMarkdown("a".repeat(MAX_MARKDOWN_LENGTH + 1)).kind).toBe(
      "plain",
    );
    expect(prepareMarkdown(`${"> ".repeat(20_000)}deep`).kind).toBe("plain");
  });

  it("falls back before a line of nested list items, whose parse is quadratic", () => {
    // Each item would check the rest of the line for a thematic break, so
    // parsing this would take minutes.
    expect(prepareMarkdown(`${"- ".repeat(49_000)}x`).kind).toBe("plain");
    expect(prepareMarkdown(`${"* ".repeat(51)}x`).kind).toBe("plain");
    // A thematic break opens no level, here after 49 items (98 levels).
    expect(prepareMarkdown("- ".repeat(60)).kind).toBe("markdown");
    expect(prepareMarkdown(`${"* ".repeat(49)}- - -`).kind).toBe("markdown");
  });

  it("falls back before lists that nest deeper on each line or continue over blank lines", () => {
    // Each list goes back through all the events nested in it: 2.5 s here.
    const deeper = Array.from(
      { length: 45 },
      (_, line) => `${" ".repeat(96 * line)}${"- ".repeat(48)}x`,
    ).join("\n");
    const started = performance.now();
    expect(prepareMarkdown(deeper).kind).toBe("plain");
    expect(performance.now() - started).toBeLessThan(500);
    // Each blank line continues every item open around it. CommonMark reads
    // a footnote label as text, so the items stay open after it, also after a
    // blank line when its indentation continues them: 0.7 to 0.8 s here.
    for (const label of ["[^a]:", "[^a\\]b]:"])
      for (const end of ["\n", "\r\n", "\r"])
        for (const body of [
          `${"- ".repeat(49)}x${end}${label}${end}y${end.repeat(63_870)}end`,
          `${"- ".repeat(47)}x${end}${end}${" ".repeat(94)}${label}${end}y z${end.repeat(60_000)}end`,
        ])
          expect(prepareMarkdown(body).kind).toBe("plain");
    // GFM continues each footnote directly in one that a line continues.
    expect(
      prepareMarkdown(
        `[^0]: x\n${"    [^1]:\n".repeat(89)}${"\n".repeat(60_000)}end`,
      ).kind,
    ).toBe("plain");
    // So does a `>` 4 columns past the indentation of the last item.
    for (const indent of [" ".repeat(98), `${"\t".repeat(24)}  `])
      for (const end of ["\n", "\r\n", "\r"])
        expect(
          prepareMarkdown(
            `${"- ".repeat(47)}x${end}${indent}>${end}y${end.repeat(60_000)}end`,
          ).kind,
        ).toBe("plain");
    // Each footnote that a line continues reads the spaces and tabs at its
    // start again, also when text comes after them: 1.1 s each here.
    const footnotes = `[^0]: x\n${"    [^1]:\n".repeat(248)}`;
    const tabs = performance.now();
    for (const end of ["\nend", "x"])
      expect(
        prepareMarkdown(`${footnotes}${"\t".repeat(96_000)}${end}`).kind,
      ).toBe("plain");
    expect(performance.now() - tabs).toBeLessThan(500);
  });

  it("parses lazy lines in linear time", () => {
    // Each line continues the quote's paragraph without a `>`. The parser
    // searched back through the whole paragraph for each one: 17 s here.
    const started = performance.now();
    expect(prepareMarkdown(`> x\n${"y\n".repeat(49_000)}`).kind).toBe(
      "markdown",
    );
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

it("peeks at a kept result without making one or keeping it longer", () => {
  const results = recentResults<string>(2, () => 1);
  expect(results.peek("a")).toBeUndefined();
  results("a", () => "first");
  results("b", () => "second");
  expect(results.peek("a")?.value).toBe("first");
  expect(results.peek("c")).toBeUndefined();
  // A peek is not a use: the oldest result is still the first to go.
  results("c", () => "third");
  expect(results.peek("a")).toBeUndefined();
  expect(results.peek("b")?.value).toBe("second");
});
