import { parseGfmTable } from "../markdown/parse-cache";
import { MAX_MARKDOWN_LENGTH, scanMarkdown } from "../relay/message-content";
import { normalizeWrappedLinks } from "./message-link-parts";

export type LiteralRange = Readonly<{ start: number; end: number }>;
type MarkdownNode = {
  type: string;
  children?: MarkdownNode[] | undefined;
  position?:
    | {
        start: { offset?: number | undefined };
        end: { offset?: number | undefined };
      }
    | undefined;
};
export type PreparedMarkdown =
  | Readonly<{ kind: "plain"; content: string }>
  | Readonly<{
      kind: "markdown";
      content: string;
      literalRanges: readonly LiteralRange[];
      spoilerDelimiters: readonly number[];
    }>;

export const isLiteralMarkdownContext = (type: string) =>
  [
    "code",
    "inlineCode",
    "link",
    "linkReference",
    "image",
    "imageReference",
    "definition",
    "html",
  ].includes(type);

export function literalRanges(
  tree: MarkdownNode,
  includeLinks: boolean,
): readonly LiteralRange[] {
  const ranges: LiteralRange[] = [];
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    if (
      isLiteralMarkdownContext(node.type) &&
      (includeLinks || node.type !== "link")
    ) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined)
        ranges.push(Object.freeze({ start, end }));
      continue;
    }
    for (let index = (node.children?.length ?? 0) - 1; index >= 0; index--) {
      const child = node.children?.[index];
      if (child) pending.push(child);
    }
  }
  return Object.freeze(ranges);
}

export function spoilerDelimiters(content: string): readonly number[] {
  if (!content.includes("||")) return Object.freeze([]);
  // Table separators are grammar, not prose. Reuse the same GFM table parser
  // as the renderer without enabling autolinks, which can consume closing pipes.
  const tree = parseGfmTable(content);
  const positions: number[] = [];
  const visit = (node: MarkdownNode) => {
    if (isLiteralMarkdownContext(node.type) || node.type === "table") return;
    const start = node.position?.start.offset,
      end = node.position?.end.offset;
    if (node.type === "text" && start !== undefined && end !== undefined) {
      for (const match of content.slice(start, end).matchAll(/\\[\s\S]|\|\|/g))
        if (match[0] === "||") positions.push(start + match.index);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return Object.freeze(positions);
}

/** Prose that no Markdown, GFM or message syntax acts on: no syntax characters,
 * `:` (shortcodes, URL schemes), `@`, `www.`, private-use placeholders, tabs or
 * other controls, line-start list or indent markers, or a space before a line
 * ending. Its tree is paragraphs of text, which `plainProseTree` builds. */
export const isPlainProse = (content: string) =>
  !/(?![\n\r])\p{Cc}|[*_`~[\]<>|#\\&!=:@\p{Co}\p{Zl}\p{Zp}\ufeff\ufffc]|www\.| [\n\r]|^ *(?:[-+]|\d+[.)])|^ {4}/imu.test(
    content,
  );

/** The tree micromark builds for `isPlainProse` content. */
export const plainProseTree = (content: string) => ({
  type: "root",
  children: content
    .split(/(?:\r\n|\r(?!\n)|\n){2,}/)
    .map((block) =>
      block
        .replace(/^ +/gm, "")
        // The lookbehind starts the tail match only at a run's start, so a long
        // mid-line space run is scanned once, not once per space.
        .replace(/^(?:\r\n?|\n)+|(?<![\r\n ])[\r\n ]+$/g, ""),
    )
    .filter(Boolean)
    .map((value) => ({
      type: "paragraph",
      children: [{ type: "text", value }],
    })),
});

/** Pure, immutable Markdown work; `preparedMarkdown` keeps recent results.
 * `scanned` receives the prepared content's scan when one was made.
 * `contentScan` is a scan of `content` that the caller already made, used in
 * place of a new one: the scan cache keeps no large scan, so a second scan of
 * a large body parses it again.
 * GFM-only extra nesting (autolinks, tables, strikethrough, footnotes) is
 * enforced at GFM parse/render time under the same `MAX_MARKDOWN_DEPTH` cap. */
export function prepareMarkdown(
  content: string,
  scanned?: (scan: ReturnType<typeof scanMarkdown>) => void,
  contentScan?: ReturnType<typeof scanMarkdown>,
): PreparedMarkdown {
  if (content.length > MAX_MARKDOWN_LENGTH)
    return Object.freeze({ kind: "plain", content });
  // Nothing in plain prose is literal, a wrapped link or a spoiler.
  if (isPlainProse(content))
    return Object.freeze({
      kind: "markdown",
      content,
      literalRanges: Object.freeze([]),
      spoilerDelimiters: Object.freeze([]),
    });

  let scan = contentScan ?? scanMarkdown(content);
  if (scan.tooDeep) return Object.freeze({ kind: "plain", content });

  const normalizationLiterals = literalRanges(scan.tree, false);
  const normalized = normalizeWrappedLinks(content, (start, end) =>
    normalizationLiterals.some(
      (range) => start < range.end && end > range.start,
    ),
  );
  if (normalized !== content) {
    scan = scanMarkdown(normalized);
    if (scan.tooDeep) return Object.freeze({ kind: "plain", content });
  }

  scanned?.(scan);
  return Object.freeze({
    kind: "markdown",
    content: normalized,
    literalRanges: literalRanges(scan.tree, true),
    spoilerDelimiters: spoilerDelimiters(normalized),
  });
}

/** Switching channels remounts every row. Keep recent results so a revisit
 * does not prepare and parse unchanged bodies again. `peek` reads a kept
 * result without making one and without making it more recent. */
export function recentResults<T>(
  budget: number,
  weigh: (key: string, value: T) => number,
) {
  const results = new Map<string, Readonly<{ value: T; weight: number }>>();
  let total = 0;
  const peek = (key: string): Readonly<{ value: T }> | undefined =>
    results.get(key);
  const get = (key: string, make: () => T) => {
    let entry = results.get(key);
    if (entry) results.delete(key);
    else {
      const value = make();
      entry = { value, weight: weigh(key, value) };
      // Keeping a result heavier than the budget would evict all the others.
      if (entry.weight > budget) return value;
      total += entry.weight;
    }
    results.set(key, entry);
    for (const [oldest, { weight }] of results) {
      if (total <= budget) break;
      results.delete(oldest);
      total -= weight;
    }
    return entry.value;
  };
  return Object.assign(get, { peek });
}
// A prepared body keeps its content and literal ranges: ~200k characters.
const preparedBodies = recentResults<PreparedMarkdown>(
  200_000,
  (content) => 100 + content.length,
);

/** A message body's prepared Markdown, shared by its renderer and link
 * previews so a row prepares it once. */
export const preparedMarkdown = (
  content: string,
  scanned?: Parameters<typeof prepareMarkdown>[1],
  contentScan?: Parameters<typeof prepareMarkdown>[2],
) =>
  preparedBodies(content, () => prepareMarkdown(content, scanned, contentScan));

type CommonMarkNode = {
  type: string;
  children?: readonly CommonMarkNode[] | undefined;
  position?:
    | {
        start: { offset?: number | undefined };
        end: { offset?: number | undefined };
      }
    | undefined;
};

function lowerBound(values: readonly number[], target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((values[mid] ?? 0) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Pair authored spoiler delimiters within each CommonMark parent node,
 * matching `remarkSpoilers` so the fallback row agrees with previews. */
export function spoilerSpans(
  content: string,
  delimiters: readonly number[],
): readonly [number, number][] {
  const scan = scanMarkdown(content);
  if (scan.tooDeep) return [];
  const spans: [number, number][] = [];
  const pending: CommonMarkNode[] = [scan.tree as unknown as CommonMarkNode];
  while (pending.length) {
    const node = pending.pop();
    if (
      !node?.children ||
      node.type === "code" ||
      node.type === "inlineCode" ||
      node.type === "html"
    )
      continue;
    const nodeDelimiters: number[] = [];
    for (const child of node.children) {
      if (child.type === "text") {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        if (start === undefined || end === undefined) continue;
        for (
          let index = lowerBound(delimiters, start);
          index < delimiters.length;
          index++
        ) {
          const offset = delimiters[index];
          if (offset === undefined || offset + 2 > end) break;
          nodeDelimiters.push(offset);
        }
      } else if (child.children) {
        pending.push(child);
      }
    }
    for (let index = 0; index + 1 < nodeDelimiters.length; index += 2) {
      const open = nodeDelimiters[index];
      const close = nodeDelimiters[index + 1];
      if (open !== undefined && close !== undefined && close > open + 2)
        spans.push([open, close]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  return spans;
}
