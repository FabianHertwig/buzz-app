// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { fromMarkdown } from "mdast-util-from-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("mdast-util-from-markdown", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("mdast-util-from-markdown")>();
  return { ...actual, fromMarkdown: vi.fn(actual.fromMarkdown) };
});
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import type { Contribution } from "../../plugins/contributions";
import type { CodeBlockRenderer } from "../conversation/contracts";
import { DOCUMENT_PROFILE, DOCUMENT_RENDER_CELLS } from "./document-profile";
import { guardDocument, parseForGuard } from "./guard";
import { isMarkdownTooDeep } from "./parse-cache";
import { MAX_STRIKETHROUGH_WORK, strikethroughWork } from "./parse-cost";
import type { MarkdownProfile } from "./profiles";
import { MarkdownDocument, sharedComponents } from "./MarkdownDocument";

afterEach(cleanup);

const diagram: Contribution<CodeBlockRenderer> = {
  id: "diagram",
  key: "test/diagram",
  pluginId: "test",
  revision: "1",
  title: "Diagram",
  matches: (language) => language === "mermaid",
  component: ({ code }) => <figure>{code}</figure>,
};
const renderers = [diagram];
const codeBlocks = { snapshot: () => renderers, subscribe: () => () => {} };

it("renders a document with copy and plugin blocks", () => {
  render(
    <MarkdownDocument
      content={"# Title\n\n- item\n\n```\nplain\n```\n\n```mermaid\ngraph\n```"}
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      capabilities={{ codeBlocks, copy: true, openLink: () => false }}
      scale="document"
      className="host"
    />,
    { wrapper: ToastProvider },
  );
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Title");
  expect(screen.getByRole("listitem")).toHaveTextContent("item");
  expect(screen.getByRole("figure")).toHaveTextContent("graph");
  expect(
    screen.getAllByRole("button", { name: "Copy code block" }),
  ).toHaveLength(2);
});

it("leaves code plain without copy or a registry", () => {
  render(
    <MarkdownDocument
      content={"```mermaid\ngraph\n```"}
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      scale="inherit"
    />,
  );
  expect(screen.queryByRole("figure")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByText("graph")).toBeInTheDocument();
});

it("keeps link elements mounted when the per-instance URL policy changes", () => {
  const draw = (base: string) => (
    <MarkdownDocument
      content="[doc](page)"
      profile={DOCUMENT_PROFILE}
      urlTransform={(url) => new URL(url, base).href}
      components={sharedComponents}
      scale="document"
    />
  );
  const view = render(draw("https://a.example/"));
  const link = screen.getByRole("link", { name: "doc" });
  expect(link).toHaveAttribute("href", "https://a.example/page");
  view.rerender(draw("https://b.example/"));
  expect(screen.getByRole("link", { name: "doc" })).toBe(link);
  expect(link).toHaveAttribute("href", "https://b.example/page");
});

it("routes links through the host when it opens them", () => {
  const openLink = vi.fn(() => true);
  render(
    <MarkdownDocument
      content="[site](https://example.com)"
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      capabilities={{ openLink }}
      scale="document"
    />,
  );
  screen.getByRole("link", { name: "site" }).click();
  expect(openLink).toHaveBeenCalledWith("https://example.com/");
});

it("shows alt text after an image fails and retries a changed source", () => {
  const draw = (name: string) => (
    <MarkdownDocument
      content={`![Chart](https://images.example/${name}.png)`}
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      capabilities={{ images: {} }}
      scale="document"
    />
  );
  const view = render(draw("missing"));
  fireEvent.error(screen.getByRole("img", { name: "Chart" }));
  expect(screen.getByText("Chart")).toBeVisible();
  view.rerender(draw("replacement"));
  expect(screen.getByRole("img", { name: "Chart" })).toHaveAttribute(
    "src",
    "https://images.example/replacement.png",
  );
});

it("uses alt text for images beyond the preview limit", () => {
  const previews = Array.from({ length: 50 }, (_, i) => `![Chart ${i}][chart]`);
  render(
    <MarkdownDocument
      content={[
        ...previews,
        "![Overflow][chart]",
        "[chart]: https://example.com/chart.png",
      ].join("\n\n")}
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      capabilities={{ images: {} }}
      scale="document"
    />,
  );
  expect(screen.getAllByRole("img")).toHaveLength(50);
  expect(screen.getByText("Overflow")).toBeVisible();
});

it("guards size, depth and expanded table cells with the profile's syntax", () => {
  const limits = { chars: 1_000_000, cells: DOCUMENT_RENDER_CELLS };
  expect(guardDocument("# fine", DOCUMENT_PROFILE, limits)).toBe(true);
  expect(guardDocument("x".repeat(11), DOCUMENT_PROFILE, { chars: 10 })).toBe(
    false,
  );
  expect(guardDocument(">".repeat(5_000), DOCUMENT_PROFILE, limits)).toBe(
    false,
  );
  const header = `|${" a |".repeat(200)}\n|${" - |".repeat(200)}\n`;
  const sparse = header + "| x |\n".repeat(60);
  expect(guardDocument(sparse, DOCUMENT_PROFILE, limits)).toBe(false);
  expect(guardDocument(sparse, DOCUMENT_PROFILE, { chars: 1e6 })).toBe(true);
  // Syntax comes from the profile: without GFM there is no table to count.
  expect(
    parseForGuard(sparse, { ...DOCUMENT_PROFILE, syntax: [] }).children.some(
      (node) => node.type === "table",
    ),
  ).toBe(false);
  expect(
    parseForGuard(sparse, {
      ...DOCUMENT_PROFILE,
      syntax: [remarkGfm],
    }).children.some((node) => node.type === "table"),
  ).toBe(true);
});

it("shares one GFM parse across guardDocument, MarkdownDocument mount, and capability rerenders", () => {
  const doc =
    "# Shared doc\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n[link](https://example.com/shared)";
  vi.mocked(fromMarkdown).mockClear();

  expect(
    guardDocument(doc, DOCUMENT_PROFILE, {
      chars: 100_000,
      cells: DOCUMENT_RENDER_CELLS,
    }),
  ).toBe(true);
  const view = render(
    <MarkdownDocument
      content={doc}
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      capabilities={{ openLink: () => false, copy: true }}
      scale="document"
    />,
    { wrapper: ToastProvider },
  );
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Shared doc",
  );
  // Guard + render share the single GFM parse.
  expect(fromMarkdown).toHaveBeenCalledTimes(1);

  // Re-rendering with a fresh capabilities object must not re-parse.
  for (let i = 0; i < 4; i++) {
    view.rerender(
      <MarkdownDocument
        content={doc}
        profile={DOCUMENT_PROFILE}
        components={sharedComponents}
        capabilities={{ openLink: () => false, copy: i % 2 === 0 }}
        scale="document"
      />,
    );
  }
  expect(fromMarkdown).toHaveBeenCalledTimes(1);

  // Editing content invalidates and renders the updated document.
  view.rerender(
    <MarkdownDocument
      content="# Updated doc"
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      capabilities={{ openLink: () => false, copy: true }}
      scale="document"
    />,
  );
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Updated doc",
  );
  expect(fromMarkdown).toHaveBeenCalledTimes(2);
});

it("renders wrapped source instead of blank when an unguarded MarkdownDocument exceeds GFM depth", () => {
  let open = "";
  let close = "";
  for (let i = 0; i < 120; i++) {
    const mark = i % 2 === 0 ? "~" : "~~";
    open += `${mark}x `;
    close = ` x${mark}${close}`;
  }
  const nestedTildes = `${open}deep-doc${close}`;
  const view = render(
    <MarkdownDocument
      content={nestedTildes}
      profile={DOCUMENT_PROFILE}
      components={sharedComponents}
      scale="document"
    />,
  );
  const code = view.container.querySelector("pre > code");
  expect(code).not.toBeNull();
  expect(code?.textContent).toBe(nestedTildes);
});

/** A header and `rows` body rows, each padded to the header's columns. */
const table = (columns: number, rows: number) =>
  `|${"h|".repeat(columns)}\n|${"-|".repeat(columns)}\n${"|x|\n".repeat(rows)}`;

it("counts the cell budget exactly, including a table without pipes", () => {
  const limits = { chars: 1_000_000, cells: DOCUMENT_RENDER_CELLS };
  const fits = (content: string) =>
    guardDocument(content, DOCUMENT_PROFILE, limits);
  expect(fits(table(100, 99))).toBe(true);
  expect(fits(`${table(100, 99)}\n|h|\n|-|\n`)).toBe(false);
  expect(fits(table(1, 10_000))).toBe(false);
  // With no pipes, a colon in the delimiter row still makes a table.
  expect(fits(`h\n:-\n${"x\n".repeat(9_999)}`)).toBe(true);
  expect(fits(`h\n:-\n${"x\n".repeat(10_000)}`)).toBe(false);
});

it("does not parse a line whose container prefix holds more levels than the depth limit", () => {
  const limits = { chars: 1_000_000, cells: DOCUMENT_RENDER_CELLS };
  const fits = (content: string) =>
    guardDocument(content, DOCUMENT_PROFILE, limits);
  // A list in a footnote that nests over many lines, each with one marker.
  const indented = Array.from(
    { length: 50 },
    (_, level) => `${" ".repeat(level ? 4 + 2 * level : 0)}- x`,
  ).join("\n");
  vi.mocked(fromMarkdown).mockClear();
  // Each list item that one line opens costs more to parse than the one
  // before, so parsing the longest of these would take seconds. GFM reads an
  // escaped bracket and a space other than a space or tab as part of a label.
  for (const deep of [
    `[^1]\n\n[^1]: ${"- ".repeat(15_000)}x`,
    `[^1]\r\r[^1]: ${"1. ".repeat(200)}x`,
    `[^a\\] b]: ${"* ".repeat(200)}x`,
    `[^1]: ${indented}`,
    `[^1]\n\n[^1]: ${"> ".repeat(150)}x`,
    `${"[^1]: ".repeat(300)}x`,
    // The parse skips a byte order mark at the start.
    `\uFEFF${"- ".repeat(6_000)}x`,
    // Each blank line continues every item open around it: 1.2 s in all.
    `${"- ".repeat(49)}x\n${"\n".repeat(63_890)}x`,
    `[^1]: ${"- ".repeat(48)}x\n${"\n".repeat(63_890)}`,
    // So does each footnote directly in one that a line continues.
    `[^0]: x\n${"    [^1]:\n".repeat(89)}${"\n".repeat(60_000)}`,
    // Each item and footnote that a line continues reads the spaces and tabs
    // at its start again.
    `[^0]: x\n${"    [^1]:\n".repeat(248)}${"\t".repeat(96_000)}\nend`,
    `${"- ".repeat(49)}x\n${"\t".repeat(96_000)}y`,
  ])
    expect(fits(deep)).toBe(false);
  expect(fromMarkdown).not.toHaveBeenCalled();
  expect(fits(`- x\n${"\n".repeat(63_890)}x`)).toBe(true);
  // Near the limit the tree decides. A list item opens two levels, and a
  // footnote or a quote one.
  expect(fits(`[^1]: ${"- ".repeat(48)}~~x~~`)).toBe(true);
  expect(fits(`[^1]: ${"- ".repeat(49)}~~x~~`)).toBe(false);
  expect(fits(`[^1]: ${"> ".repeat(96)}~~x~~`)).toBe(true);
  expect(fits(`[^1]: ${"> ".repeat(97)}~~x~~`)).toBe(false);
});

it("does not parse past the strikethrough work limit, counted per paragraph", () => {
  const limits = { chars: 1_000_000, cells: DOCUMENT_RENDER_CELLS };
  const fits = (content: string) =>
    guardDocument(content, DOCUMENT_PROFILE, limits);
  // `runs` runs that can close, in `length` characters.
  const block = (runs: number, length: number) =>
    `${"x~ ".repeat(runs)}${"a".repeat(length - 3 * runs)}`;
  expect(100 * 5_000).toBe(MAX_STRIKETHROUGH_WORK);
  expect(fits(block(100, 5_000))).toBe(true);
  vi.mocked(fromMarkdown).mockClear();
  expect(fits(block(100, 5_001))).toBe(false);
  // Only the parse of GFM's block syntax, which has no strikethrough cost.
  expect(fromMarkdown).toHaveBeenCalledTimes(1);
  // A `~~` closes once: 100 pairs of `~~w~~` in 5,000 characters fit.
  const pairs = (count: number, length: number) =>
    `${"~~w~~ ".repeat(count)}${"a".repeat(length - 6 * count)}`;
  expect(fits(pairs(100, 5_000))).toBe(true);
  expect(fits(pairs(100, 5_001))).toBe(false);
  // Code is not resolved, and a `~~~` fence closes nothing.
  expect(fits(`${pairs(100, 5_000)}\n~~~ts\n${"x~ ".repeat(1_000)}\n~~~`)).toBe(
    true,
  );
  // Each paragraph resolves on its own, so a blank line splits the work.
  // The estimate decides this text, so GFM's own parse is the only one.
  const half = block(50, 5_000);
  for (const blank of ["\n\n", "\n \t\n", "\r\n\r\n", "\r\r"]) {
    vi.mocked(fromMarkdown).mockClear();
    expect(fits(`${half}${blank}${half}`)).toBe(true);
    expect(fromMarkdown).toHaveBeenCalledTimes(1);
  }
  // A line break, or a line that cannot start a list item, does not: split
  // there, these two parts would fit.
  const part = block(50, 4_000);
  for (const join of [" ", "\n", "\r\n", "\n    - ", "\n2. "])
    expect(fits(`${part}${join}${part}`)).toBe(false);
  // Each list item is its own paragraph too, and the estimate decides it.
  const items = Array.from({ length: 300 }, (_, i) => `~~item ${i}~~ done`);
  vi.mocked(fromMarkdown).mockClear();
  expect(fits(items.map((item) => `- ${item}`).join("\n"))).toBe(true);
  expect(fromMarkdown).toHaveBeenCalledTimes(1);
  expect(fits(items.map((item) => `   * ${item}`).join("\n"))).toBe(true);
  expect(fits(items.join("\n"))).toBe(false);
  // A run after whitespace cannot close, so paths do not count.
  expect(fits("see ~/x ".repeat(12_000))).toBe(true);
  expect(fits("a ~~b~~ c")).toBe(true);
});

it("counts the strikethrough work of each paragraph, heading and cell, and none in code", () => {
  const limits = { chars: 1_000_000, cells: DOCUMENT_RENDER_CELLS };
  const fits = (content: string) =>
    guardDocument(content, DOCUMENT_PROFILE, limits);
  // Ordinary documents past the estimate by blank lines and bullet items.
  for (const document of [
    Array.from(
      { length: 120 },
      (_, i) => `${i + 1}. ~~struck~~ entry number ${i} of the list`,
    ).join("\n"),
    `\`\`\`sh\n${Array.from({ length: 400 }, (_, i) => `git rebase -i HEAD~${(i % 9) + 1} # step ${i}`).join("\n")}\n\`\`\``,
    `| old | new |\n| - | - |\n${Array.from({ length: 150 }, (_, i) => `| ~~old ${i}~~ new | x |`).join("\n")}`,
    `# ${"~~w~~ ".repeat(50)}\n${"text ".repeat(2_000)}`,
  ]) {
    expect(strikethroughWork(document)).toBeGreaterThan(MAX_STRIKETHROUGH_WORK);
    expect(fits(document)).toBe(true);
  }
  // Each cell of a table resolves on its own, not its row: 2 cells of 50
  // runs in 3,500 characters fit, and one cell of 100 runs in 7,000 does not.
  const cell = `${"x~ ".repeat(50)}${"a".repeat(3_346)}`;
  expect(fits(`| a | b |\n| - | - |\n| ${cell} | ${cell} |`)).toBe(true);
  expect(fits(`| a |\n| - |\n| ${cell}${cell} |`)).toBe(false);
  // A heading resolves its own text: 100 runs in 5,000 characters fit.
  const runs = (length: number) =>
    `${"x~ ".repeat(100)}${"a".repeat(length - 300)}`;
  expect(fits(`# ${runs(4_998)}`)).toBe(true);
  expect(fits(`# ${runs(5_000)}`)).toBe(false);
  // A footnote definition resolves the text after its label, and its
  // paragraph continues on an indented line, which is not code.
  expect(fits(`[^1]: ${runs(5_000)}`)).toBe(true);
  expect(fits(`[^1]: ${runs(5_001)}`)).toBe(false);
  expect(fits(`[^1]: x\n    ${runs(5_000)}`)).toBe(false);
});

it("applies the strikethrough limit to GFM with options or with other syntax", () => {
  const costly = "~a~".repeat(20_000);
  for (const syntax of [[[remarkGfm, {}]], [remarkGfm, () => undefined]]) {
    const profile = { ...DOCUMENT_PROFILE, syntax } as MarkdownProfile;
    const fits = (content: string) =>
      guardDocument(content, profile, { chars: 1_000_000 });
    expect(fits(costly)).toBe(false);
    expect(fits("a ~~b~~ c")).toBe(true);
  }
});

it("applies the depth limit to GFM with options or with other syntax", () => {
  // CommonMark reads this as one paragraph of text; GFM nests each `~~`.
  const nested = (levels: number) =>
    `${"~~a ".repeat(levels)}x${" b~~".repeat(levels)}`;
  for (const syntax of [
    [[remarkGfm, { singleTilde: false }]],
    [remarkGfm, () => undefined],
  ]) {
    const profile = { ...DOCUMENT_PROFILE, syntax } as MarkdownProfile;
    for (const limits of [
      { chars: 1_000_000 },
      { chars: 1_000_000, cells: DOCUMENT_RENDER_CELLS },
    ]) {
      const fits = (content: string) => guardDocument(content, profile, limits);
      expect(fits(nested(98))).toBe(true);
      expect(fits(nested(99))).toBe(false);
      // GFM's transforms make a link of a literal autolink after a quote
      // mark, which adds a level after the parse.
      expect(fits(`${"> ".repeat(97)}"www.example.com"`)).toBe(true);
      expect(fits(`${"> ".repeat(98)}"www.example.com"`)).toBe(false);
    }
    // The parse stops before GFM's recursive transforms overflow the stack.
    let caught: unknown;
    try {
      parseForGuard(`${"> ".repeat(10_000)}www.example.com`, profile);
    } catch (error) {
      caught = error;
    }
    expect(isMarkdownTooDeep(caught)).toBe(true);
  }
});
