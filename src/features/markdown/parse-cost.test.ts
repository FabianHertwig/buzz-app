import { describe, expect, it } from "vitest";
import { MAX_MARKDOWN_DEPTH } from "./parse-cache";
import {
  blockStrikethroughWork,
  containersTooCostly,
  inlineWork,
  lineNestsTooDeep,
  MAX_CONTAINER_WORK,
  MAX_INLINE_WORK,
  MAX_STRIKETHROUGH_WORK,
  strikethroughTooCostly,
} from "./parse-cost";

const nests = (content: string) =>
  lineNestsTooDeep(content, MAX_MARKDOWN_DEPTH);

describe("lineNestsTooDeep", () => {
  it("counts the levels that the markers of one line open", () => {
    // A list item or a footnote label counts two levels, and a `>` one.
    expect(nests(`${"- ".repeat(50)}x`)).toBe(false);
    expect(nests(`${"- ".repeat(51)}x`)).toBe(true);
    expect(nests(`${"1. ".repeat(51)}x`)).toBe(true);
    expect(nests(`${"[^a]: ".repeat(50)}x`)).toBe(false);
    expect(nests(`${"[^a]: ".repeat(51)}x`)).toBe(true);
    expect(nests(`${"> ".repeat(100)}x`)).toBe(false);
    expect(nests(`${">".repeat(101)}x`)).toBe(true);
    // Each line counts on its own, and a thematic break opens nothing.
    expect(nests(`${"- ".repeat(50)}x\n`.repeat(100))).toBe(false);
    expect(nests("- ".repeat(200))).toBe(false);
    // The parse skips one byte order mark at the start, and reads a second
    // one as text.
    expect(nests(`\uFEFF${"- ".repeat(51)}x`)).toBe(true);
    expect(nests(`\uFEFF\uFEFF${"- ".repeat(51)}x`)).toBe(false);
  });

  it("counts each column of indentation before a marker as a level", () => {
    // Each list item that a line continues needs 2 more columns.
    const nested = (lines: number) =>
      Array.from(
        { length: lines },
        (_, line) => `${"  ".repeat(line)}- x`,
      ).join("\n");
    expect(nests(nested(50))).toBe(false);
    expect(nests(nested(51))).toBe(true);
    // Lists nested 48 items deeper on each line: 2.5 s to parse at 100 KB.
    const deeper = Array.from(
      { length: 45 },
      (_, line) => `${" ".repeat(96 * line)}${"- ".repeat(48)}x`,
    ).join("\n");
    expect(nests(deeper)).toBe(true);
    // A tab counts as 4 columns.
    expect(nests(`${"\t".repeat(24)}- x`)).toBe(false);
    expect(nests(`${"\t".repeat(25)}- x`)).toBe(true);
    // The first space after a marker belongs to it, and the next ones count.
    expect(nests(`${">  ".repeat(50)}x`)).toBe(false);
    expect(nests(`${">  ".repeat(51)}x`)).toBe(true);
    // Indentation alone opens nothing, so code can be indented far. A list
    // marker in code after 100 columns is rejected.
    expect(nests(`${" ".repeat(1_000)}x`)).toBe(false);
    expect(nests(`${" ".repeat(1_000)}- - -`)).toBe(false);
    expect(nests(`${" ".repeat(99)}- x`)).toBe(true);
  });
});

describe("containersTooCostly", () => {
  // `lines` blank lines after a line that opens `items`.
  const blank = (items: string, lines: number, line = "\n") =>
    `${items}x\n${line.repeat(lines)}`;

  it("counts the open list items and footnotes that each blank line continues", () => {
    expect(MAX_CONTAINER_WORK).toBe(50 * 5_000);
    expect(containersTooCostly(blank("- ".repeat(50), 5_000))).toBe(false);
    expect(containersTooCostly(blank("- ".repeat(50), 5_001))).toBe(true);
    expect(containersTooCostly(blank(`[^1]: ${"1. ".repeat(49)}`, 5_001))).toBe(
      true,
    );
    // A line of spaces, or one that ends in its `>` markers, is blank too.
    expect(containersTooCostly(blank("- ".repeat(50), 5_001, " \n"))).toBe(
      true,
    );
    // A `>` is not a list item.
    expect(
      containersTooCostly(blank(`> ${"- ".repeat(50)}`, 5_000, ">\n")),
    ).toBe(false);
    expect(
      containersTooCostly(blank(`> ${"- ".repeat(50)}`, 5_001, ">\n")),
    ).toBe(true);
    // CRLF ends one line, and so does CR.
    expect(containersTooCostly(blank("- ".repeat(50), 5_000, "\r\n"))).toBe(
      false,
    );
    expect(containersTooCostly(blank("- ".repeat(50), 5_001, "\r"))).toBe(true);
    expect(containersTooCostly(`\uFEFF${blank("- ".repeat(50), 5_001)}`)).toBe(
      true,
    );
    // One list item never reaches the limit within the length limit.
    expect(containersTooCostly(blank("- ", 100_000))).toBe(false);
  });

  it("keeps the items open after a line of text, and not after a blank line", () => {
    // A line of text can continue the paragraph of the last item without
    // markers, so the items stay open.
    expect(
      containersTooCostly(`${"- ".repeat(50)}x\ny\n${"\n".repeat(5_001)}`),
    ).toBe(true);
    // So can a line of only a list or footnote marker, and the line after it,
    // or of a `>` after 4 or more columns, but not a line of only `>` markers.
    const marked = (line: string) =>
      containersTooCostly(
        `${"- ".repeat(50)}x\n${line}\ny\n${"\n".repeat(5_001)}`,
      );
    expect(marked("[^a]:")).toBe(true);
    expect(marked("-")).toBe(true);
    expect(marked(`${" ".repeat(104)}>`)).toBe(true);
    expect(marked("> >    >")).toBe(true);
    expect(marked("\t>")).toBe(true);
    expect(marked(">")).toBe(false);
    expect(marked("   > > ")).toBe(false);
    // A line of markers is not blank to the items open before them.
    expect(
      containersTooCostly(`${"- ".repeat(50)}x\n${"-\n".repeat(5_001)}`),
    ).toBe(false);
    // After a blank line, a line continues only the items that its
    // indentation can, 2 columns each.
    const continuing = (line: string) =>
      containersTooCostly(
        `${"- ".repeat(50)}x\n\n${line}\n${"\n".repeat(5_001)}`,
      );
    expect(continuing("y")).toBe(false);
    expect(continuing(`${" ".repeat(98)}y`)).toBe(false);
    expect(continuing(`${" ".repeat(100)}y`)).toBe(true);
    // A footnote label is text, which the next line can continue, and an
    // empty list item is not.
    expect(continuing(`${" ".repeat(98)}[^b]:\ny`)).toBe(true);
    expect(continuing(`${" ".repeat(98)}-\ny`)).toBe(false);
    // After a blank line, an indented `>` is code, which no line continues
    // without the indentation.
    expect(continuing(`${" ".repeat(104)}>\ny`)).toBe(false);
    // GFM continues the footnotes directly in one that 4 columns continue, so
    // each of these lines nests one more. Without the indentation, they are
    // siblings.
    const footnotes = (line: string) =>
      containersTooCostly(`[^0]: x\n${line.repeat(89)}${"\n".repeat(60_000)}`);
    expect(footnotes("    [^1]:\n")).toBe(true);
    expect(footnotes("[^1]: x\n")).toBe(false);
    // A line can open more than one.
    expect(
      containersTooCostly(
        `[^0]: x\n${"    [^1]: [^2]: [^3]:\n".repeat(89)}${"\n".repeat(1_000)}`,
      ),
    ).toBe(true);
    // Once closed, they do not continue the list items that open after them.
    expect(
      containersTooCostly(
        `[^0]: x\n${"[^1]: x\n".repeat(89)}\n${"- ".repeat(50)}x\n\n    y\n${"\n".repeat(5_001)}`,
      ),
    ).toBe(false);
    // Sibling items close the one before them, also empty ones and thematic
    // breaks.
    for (const line of ["- x\n", "-\n", "- - -\n"])
      expect(
        containersTooCostly(`${line.repeat(10_000)}${"\n".repeat(60_000)}`),
      ).toBe(false);
  });

  it("counts 8 for each item that the indentation of a line continues", () => {
    // Each item needs 2 columns, and a tab counts as 4.
    const indented = (lines: number) =>
      `${"- ".repeat(6)}x\n${"\t\t\ty\n".repeat(lines)}`;
    expect(containersTooCostly(indented(5_208))).toBe(false);
    expect(containersTooCostly(indented(5_209))).toBe(true);
  });

  it("counts 1 for each 16 columns at the start of a line, for each item that it checks", () => {
    // Each check reads all the spaces and tabs again, also when text comes
    // after them. A blank line checks each item.
    const items = `${"- ".repeat(49)}x\n`;
    expect(containersTooCostly(`${items}${"\t".repeat(20_375)}\n`)).toBe(false);
    expect(containersTooCostly(`${items}${"\t".repeat(20_376)}\n`)).toBe(true);
    // Also when it has fewer columns than the items need.
    const blanks = (lines: number) =>
      containersTooCostly(`${items}${`${" ".repeat(64)}\n`.repeat(lines)}`);
    expect(blanks(499)).toBe(false);
    expect(blanks(500)).toBe(true);
    expect(containersTooCostly(`${items}${" ".repeat(81_519)}y`)).toBe(false);
    expect(containersTooCostly(`${items}${" ".repeat(81_520)}y`)).toBe(true);
    // Another line checks the items that it continues, and the first one that
    // it does not.
    const short = (lines: number) =>
      containersTooCostly(
        `${"- ".repeat(50)}x\n${`${" ".repeat(96)}y\n`.repeat(lines)}`,
      );
    expect(short(368)).toBe(false);
    expect(short(369)).toBe(true);
    // Each nested footnote checks them too.
    const footnotes = (count: number) =>
      `[^0]: x\n${"    [^1]:\n".repeat(count - 1)}`;
    expect(
      containersTooCostly(`${footnotes(100)}${"\t".repeat(8_383)}\nend`),
    ).toBe(false);
    expect(
      containersTooCostly(`${footnotes(100)}${"\t".repeat(8_384)}\nend`),
    ).toBe(true);
    expect(containersTooCostly(`${footnotes(100)}${"\t".repeat(8_387)}x`)).toBe(
      false,
    );
    expect(containersTooCostly(`${footnotes(100)}${"\t".repeat(8_388)}x`)).toBe(
      true,
    );
    expect(
      containersTooCostly(`${footnotes(249)}${"\t".repeat(96_000)}\nend`),
    ).toBe(true);
    expect(
      containersTooCostly(`${footnotes(1)}${"\t".repeat(96_000)}\nend`),
    ).toBe(false);
  });
});

describe("blockStrikethroughWork", () => {
  it("reads the positions of the parse after one byte order mark", () => {
    expect(blockStrikethroughWork("\uFEFF~a~")).toBe(3);
    // The parse reads a second one as text.
    expect(blockStrikethroughWork("\uFEFF\uFEFF~a~")).toBe(4);
    const runs = `${"~a ".repeat(6)}${"\\! ".repeat(27_767)}${" a~".repeat(6)}`;
    expect(blockStrikethroughWork(runs)).toBeGreaterThan(
      MAX_STRIKETHROUGH_WORK,
    );
    expect(strikethroughTooCostly(`\uFEFF${runs}`)).toBe(true);
  });

  it("does not count code spans, except after a possible literal autolink", () => {
    const code = `\`${"HEAD~1 ".repeat(300)}\``;
    expect(strikethroughTooCostly(code)).toBe(false);
    // A `~` right after a code span can still close.
    expect(blockStrikethroughWork("`~`~")).toBe(4);
    // GFM reads the first backtick as part of the link, so the rest is text.
    expect(strikethroughTooCostly(`www.a/${code}`)).toBe(true);
    expect(strikethroughTooCostly(`HTTPS://a/${code}`)).toBe(true);
  });
});

describe("inlineWork", () => {
  it("counts each emphasis run and each `]` once for each character of its block", () => {
    expect(inlineWork("plain words")).toBe(0);
    // `**` is one run.
    expect(inlineWork("**a**")).toBe(2 * 5);
    expect(inlineWork("*a_ ")).toBe(2 * 4);
    expect(inlineWork("[a]")).toBe(1 * 3);
    // Runs that can only open count too.
    expect(inlineWork("*a")).toBe(1 * 2);
    expect(inlineWork("`*`")).toBe(1 * 3);
  });

  it("does not count a `_` run between letters or digits", () => {
    expect(inlineWork("snake_case_name")).toBe(0);
    expect(inlineWork("a__1")).toBe(0);
    expect(inlineWork("_a_")).toBe(2 * 3);
    expect(inlineWork("a_b_")).toBe(1 * 4);
    expect(inlineWork("a_.")).toBe(1 * 3);
    expect(inlineWork("é_ü")).toBe(0);
    // A letter outside the Basic Multilingual Plane takes two code units.
    expect(inlineWork("\u{1D400}_\u{1D401}")).toBe(0);
    expect(inlineWork("\u{1D400}_ ")).toBe(1 * 4);
    // Each run matches once, so a long run between letters takes no time.
    const start = performance.now();
    expect(inlineWork(`a${"_".repeat(64_000)}b`)).toBe(0);
    expect(inlineWork(`a ${"_".repeat(64_000)}b`)).toBe(64_003);
    expect(performance.now() - start).toBeLessThan(50);
  });

  it("counts each paragraph and list item on its own", () => {
    expect(inlineWork("*a*\n*a*")).toBe(4 * 7);
    expect(inlineWork("*a*\n\n*a*")).toBe(2 * (2 * 3));
    expect(inlineWork("*a*\n- *a*")).toBe(2 * 3 + 2 * 5);
  });

  it("puts the limit between 705 and 706 repeats of the slowest text in a footnote", () => {
    // 2n + 1 runs in 4n + 10 characters.
    const footnote = (n: number) => `[^1]: x "${"*a_ ".repeat(n)}"`;
    expect(inlineWork(footnote(705))).toBe(1_411 * 2_830);
    expect(inlineWork(footnote(705))).toBeLessThanOrEqual(MAX_INLINE_WORK);
    expect(inlineWork(footnote(706))).toBe(1_413 * 2_834);
    expect(inlineWork(footnote(706))).toBeGreaterThan(MAX_INLINE_WORK);
  });
});
