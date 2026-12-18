import type { Nodes as Node } from "mdast";
import { fromMarkdown, type Options } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { gfmTable } from "micromark-extension-gfm-table";

// Checks that run before a parse and reject text whose parse would take time
// that grows with the square of its length, or with its length times its
// nesting.

const isBlank = (code: number) => code === 9 || code === 32;
const isDigit = (code: number) => code >= 48 && code <= 57;
const isLineEnding = (code: number) => code === 10 || code === 13;
/** A space, a tab, a line ending, or past the end (`NaN`). */
const endsMarker = (code: number) =>
  isBlank(code) || isLineEnding(code) || Number.isNaN(code);
/** Where the parse starts: micromark skips one byte order mark at the start
 * of the text, and its positions do not count it. */
const textStart = (content: string) =>
  content.charCodeAt(0) === 0xfeff ? 1 : 0;

/** Where a container marker that starts at `at` ends, and the levels that
 * `lineNestsTooDeep` counts for it. `undefined` when no marker starts there. */
function containerMarker(text: string, at: number) {
  const code = text.charCodeAt(at);
  if (code === 62) return { end: at + 1, levels: 1 };
  if (
    (code === 42 || code === 43 || code === 45) &&
    endsMarker(text.charCodeAt(at + 1))
  )
    return { end: at + 1, levels: 2 };
  let end = at;
  while (end - at < 9 && isDigit(text.charCodeAt(end))) end++;
  if (end > at) {
    const after = text.charCodeAt(end);
    return (after === 41 || after === 46) &&
      endsMarker(text.charCodeAt(end + 1))
      ? { end: end + 1, levels: 2 }
      : undefined;
  }
  if (!text.startsWith("[^", at)) return undefined;
  // As GFM reads a label: 1 to 999 characters with no space, tab, line
  // ending or `[`, where `\` escapes a bracket or a backslash.
  for (end = at + 2; end - at - 2 <= 999; end++) {
    const char = text[end];
    if (char === "]")
      return end > at + 2 && text[end + 1] === ":"
        ? { end: end + 2, levels: 2 }
        : undefined;
    if (char === undefined || "[ \t\n\r".includes(char)) return undefined;
    if (char === "\\" && "[\\]".includes(text[end + 1] ?? "x")) end++;
  }
  return undefined;
}

/** The trailing run of a line that holds only `marker` characters, spaces
 * and tabs: where it starts, and how many markers it holds. */
function markerRun(text: string, lineEnd: number, marker: number) {
  let start = lineEnd;
  let markers = 0;
  for (; start > 0; start--) {
    const code = text.charCodeAt(start - 1);
    if (code === marker) markers++;
    else if (!isBlank(code)) break;
  }
  return { start, markers };
}

/** Whether the container prefix of one line can hold more levels than
 * `limit`, the depth limit. A list item counts two levels, as it opens a list and
 * an item, and a GFM footnote label two too, as the parse checks each open
 * footnote and list item again on every line, also a blank one. A `>` counts
 * one: a blank line ends a quote. A line continues the containers open
 * around it with their markers or with indentation, and an open list item
 * needs at least 2 columns of it, so each column of indentation before a
 * marker counts as a level, and a tab as 4 columns. The first space or tab
 * after a marker belongs to the marker. A `-` or `*` that starts a thematic
 * break opens nothing, as in the parse.
 *
 * Past this, the parse takes time that grows with the square of the levels:
 * each list item on one line checks the rest of the line for a thematic break
 * and goes back through the items open around it, and each list goes back
 * through all the events nested in it. Below it, every line continues each
 * container open around it, which `containersTooCostly` bounds.
 *
 * It also reads markers and indentation in code, which open nothing, so it
 * can reject a code line of more than 50 list markers, or a list marker after
 * about 100 columns of indentation. Linear in the length. */
export function lineNestsTooDeep(content: string, limit: number) {
  let levels = 0;
  // Columns of indentation since the last marker.
  let indent = 0;
  // Whether the next space or tab ends a marker.
  let separator = false;
  let atMarkers = true;
  // Of the line at `index`, once a `-` or `*` marker needs them.
  let lineEnd = -1;
  let dashes = { start: 0, markers: 0 };
  let stars = { start: 0, markers: 0 };
  for (let index = textStart(content); index < content.length; ) {
    const code = content.charCodeAt(index);
    if (isLineEnding(code)) {
      levels = 0;
      indent = 0;
      separator = false;
      atMarkers = true;
      index++;
    } else if (!atMarkers) index++;
    else if (isBlank(code)) {
      if (separator) separator = false;
      else indent += code === 9 ? 4 : 1;
      index++;
    } else {
      const marker = containerMarker(content, index);
      if (marker && (code === 42 || code === 45)) {
        if (lineEnd < index) {
          lineEnd = index;
          while (
            lineEnd < content.length &&
            !"\n\r".includes(content.charAt(lineEnd))
          )
            lineEnd++;
          dashes = markerRun(content, lineEnd, 45);
          stars = markerRun(content, lineEnd, 42);
        }
        const run = code === 45 ? dashes : stars;
        if (index >= run.start) {
          // Every marker of the run before this one opened an item.
          if (run.markers >= 3) atMarkers = false;
          run.markers--;
        }
      }
      if (!marker || !atMarkers) atMarkers = false;
      else {
        levels += indent + marker.levels;
        if (levels > limit) return true;
        indent = 0;
        separator = true;
        index = marker.end;
      }
    }
  }
  return false;
}

/** At this limit, blank lines in nested list items add about 70 ms to one
 * parse in Node. */
export const MAX_CONTAINER_WORK = 250_000;
/** Per list item that it continues, indentation costs about 8 times as much
 * to parse as a blank line. */
const INDENT_WORK = 8;
/** Each list item and footnote that the parse checks reads the spaces and
 * tabs at the start of the line again, at about 12 to 14 ns for each column
 * in Node. So 16 columns for each check count 1, as each item that a blank
 * line continues does. */
const COLUMN_WORK_SHIFT = 4;

/** Whether the lines of the text continue more list items and footnotes than
 * `MAX_CONTAINER_WORK`. A blank line continues each one open around it, and
 * the indentation of a line one for each 2 columns, as each one needs at
 * least 2. Each continuation checks the line again, so 100 KB of blank lines
 * in 49 nested list items take about 1.2 s to parse in Node, though each line
 * is short enough for `lineNestsTooDeep`. A line that holds a list item or
 * footnote marker is not blank to the ones open before the marker: only its
 * indentation continues them. GFM looks for the 4 columns that continue a
 * footnote in the last indentation that it read. So when 4 columns continue
 * a footnote, the footnotes directly in it continue with no more columns:
 * 90 nested footnotes with 60,000 blank lines took 1.4 s, and 4,000 lines
 * that each nest one more took 12 s. Each check also reads all the spaces and
 * tabs at the start of the line again before it finds whether the line is
 * blank, also when text comes after them: 249 nested footnotes and one line
 * of 96,000 tabs took 1.1 s. So each check counts the columns of these too.
 *
 * It counts the items that can be open, and the footnotes of them. After a
 * line, they are the ones that its indentation continues and its markers
 * open. After a line of text, the ones before it can stay open too, as the
 * line can continue a paragraph without the markers. So can a line of only
 * list item markers after text. A line with a footnote label is a line of
 * text, also after a blank line, because CommonMark reads the label as text.
 * A blank line ends the paragraph, so the line after it cannot, and so does
 * a line of only `>` markers, each after less than 4 columns of indentation.
 * After 4 or more, a `>` can be text in the paragraph. So this can count more
 * items than the parse keeps open, such as after an empty list item. Linear
 * in the length. */
export function containersTooCostly(content: string) {
  let work = 0;
  let open = 0;
  let footnotes = 0;
  // Whether the line before had text, which this line can continue.
  let text = false;
  for (let index = textStart(content); index < content.length; ) {
    // Of indentation before the first marker that opens an item: the items
    // open before it can need only those.
    let columns = 0;
    let opened = 0;
    // Columns of indentation since the last marker, and whether a `>` came
    // after 4 or more.
    let indent = 0;
    let indentedQuote = false;
    let labels = 0;
    for (;;) {
      const code = content.charCodeAt(index);
      if (isBlank(code)) {
        const width = code === 9 ? 4 : 1;
        if (!opened) columns += width;
        indent += width;
        index++;
        continue;
      }
      const marker = containerMarker(content, index);
      if (!marker) break;
      if (code !== 62) opened++;
      else if (indent >= 4) indentedQuote = true;
      if (code === 91) labels++;
      indent = 0;
      index = marker.end;
    }
    const code = content.charCodeAt(index);
    const blank = isLineEnding(code) || Number.isNaN(code);
    const continued = Math.min(
      open,
      (columns >> 1) + (columns >= 4 ? footnotes : 0),
    );
    const empty = blank && !opened;
    // A blank line checks every one, and another line each one that it
    // continues and the first one that it does not.
    const checks = empty ? open : Math.min(open, continued + 1);
    work +=
      (empty ? open : 0) +
      INDENT_WORK * continued +
      checks * (columns >> COLUMN_WORK_SHIFT);
    if (work > MAX_CONTAINER_WORK) return true;
    if (empty) text &&= indentedQuote;
    else {
      open = Math.max(text ? open : 0, continued + opened);
      footnotes = Math.min(footnotes + labels, open);
      text ||= labels > 0 || !blank;
    }
    while (index < content.length && !isLineEnding(content.charCodeAt(index)))
      index++;
    index += content.startsWith("\r\n", index) ? 2 : 1;
  }
  return false;
}

/** A blank line ends a paragraph, and so does a line that starts a bullet list
 * item with content, because CommonMark lets one interrupt a paragraph. A
 * plain line break does not, so text that continues on the next line stays in
 * its block. */
const TEXT_BREAK =
  /(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r(?!\n)|\n)|(?= {0,3}[-*+][ \t]+\S))/;

/** A `~` run that can close strikethrough: only after a character that is not
 * whitespace, and the run starts there, so a `~~` counts once. A run of 3 or
 * more closes nothing and counts too. */
const CLOSING_RUN = /(?<=[^\s~])~+/g;
const closingWork = (text: string) =>
  (text.match(CLOSING_RUN)?.length ?? 0) * text.length;

/** GFM resolves strikethrough once in each paragraph, heading or table cell.
 * Each `~` run that can close scans back through the events of that text,
 * and each match resolves the span inside it again, so the work grows with
 * closing runs times text. This counts the runs in each block, in code too,
 * and a block holds whole paragraphs, so it never counts fewer than the
 * parser resolves. Linear in the length. */
export const strikethroughWork = (content: string) => {
  let work = 0;
  for (const block of content.split(TEXT_BREAK)) work += closingWork(block);
  return work;
};
/** At this limit, the slowest text measured (links in nested spans) adds
 * about 70 ms to one parse in Node. */
export const MAX_STRIKETHROUGH_WORK = 500_000;

/** A `*` or `_` run, or a `]`. Each one that can close emphasis or a link
 * scans back through the events of its paragraph, heading or table cell for
 * an opener. Runs that can only open count too, and so do runs in code. With
 * no lookaround, each run matches once, so the scan is linear. */
const INLINE_RUN = /\*+|\]|_+/g;
const ENDS_IN_WORD = /[\p{L}\p{N}]$/u;
const STARTS_IN_WORD = /^[\p{L}\p{N}]/u;

/** The runs of `block` that can close emphasis or a link. A `_` run between
 * letters or digits can neither open nor close, so it does not count. */
const inlineRuns = (block: string) => {
  let runs = 0;
  for (const { 0: run, index } of block.matchAll(INLINE_RUN))
    if (
      run[0] !== "_" ||
      // Two code units hold any code point before or after the run.
      !ENDS_IN_WORD.test(block.slice(Math.max(0, index - 2), index)) ||
      !STARTS_IN_WORD.test(
        block.slice(index + run.length, index + run.length + 2),
      )
    )
      runs++;
  return runs;
};

/** The emphasis and link work of an inline parse: these runs times the text,
 * in the blocks of `strikethroughWork`, so it never counts fewer than the
 * parser resolves. Linear in the length. */
export const inlineWork = (content: string) => {
  let work = 0;
  for (const block of content.split(TEXT_BREAK))
    work += inlineRuns(block) * block.length;
  return work;
};
/** At this limit, the slowest repeated text measured (`*a_ ` in a table cell)
 * takes about 27 ms to parse in Node, and random mixes took up to 57 ms. */
export const MAX_INLINE_WORK = 4_000_000;

// GFM's block syntax without strikethrough, whose blocks are GFM's own:
// strikethrough, autolinks and task list items change only inline text.
const GFM_BLOCKS: Options = {
  extensions: [gfmFootnote(), gfmTable()],
  mdastExtensions: [gfmFootnoteFromMarkdown(), gfmTableFromMarkdown()],
};
const RESOLVES_STRIKETHROUGH = new Set(["paragraph", "heading", "tableCell"]);
/** Where GFM can start a literal autolink, which holds all text to the next
 * space, backticks too. */
export const AUTOLINK_LITERAL = /www\.|https?:\/\//i;

/** A literal autolink needs `www.`, `http://`, `https://` or, for an email,
 * an `@`. GFM also finds one in text that an escape or a character reference
 * makes, such as `www\.` or `&commat;`. */
export const mayHoldAutolink = (content: string) =>
  content.includes("@") ||
  content.includes("\\") ||
  content.includes("&") ||
  AUTOLINK_LITERAL.test(content);

/** The source of a block, with the code spans in it as `x`, because a `~` in
 * code cannot close strikethrough. GFM reads a backtick in a literal autolink
 * as part of the link, which can change all the code spans after it, so only
 * the ones before the first possible autolink change. */
function liveText(source: string, block: Node) {
  const start = block.position?.start.offset ?? 0;
  const text = source.slice(start, block.position?.end.offset ?? source.length);
  const autolink = text.search(AUTOLINK_LITERAL);
  let live = "";
  let at = 0;
  const pending: Node[] =
    "children" in block ? [...block.children].reverse() : [];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "inlineCode") {
      const from = (node.position?.start.offset ?? start) - start;
      if (autolink >= 0 && from >= autolink) break;
      const to = (node.position?.end.offset ?? start) - start;
      live += `${text.slice(at, from)}${"x".repeat(to - from)}`;
      at = to;
    } else if ("children" in node)
      for (const child of [...node.children].reverse()) pending.push(child);
  }
  return live + text.slice(at);
}

/** The strikethrough work in the exact text that GFM resolves it in: each
 * paragraph, heading and table cell, and never code. Each block is its
 * source, with the container markers of its lines. */
export function blockStrikethroughWork(content: string) {
  let work = 0;
  const pending: Node[] = [fromMarkdown(content, GFM_BLOCKS)];
  // The positions of the parse.
  const source = content.slice(textStart(content));
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (RESOLVES_STRIKETHROUGH.has(node.type))
      work += closingWork(liveText(source, node));
    else if ("children" in node)
      for (const child of node.children) pending.push(child);
  }
  return work;
}

/** Whether GFM would do more strikethrough work than
 * `MAX_STRIKETHROUGH_WORK`. The estimate by blocks decides most text without
 * a parse. Past it, such as for a long list or code with `HEAD~1`, one parse
 * of the block syntax, which has no strikethrough cost, finds the exact
 * blocks. */
export const strikethroughTooCostly = (content: string) =>
  strikethroughWork(content) > MAX_STRIKETHROUGH_WORK &&
  blockStrikethroughWork(content) > MAX_STRIKETHROUGH_WORK;
