import type { Root } from "mdast";
import { fromMarkdown, type Options } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfm } from "micromark-extension-gfm";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import remarkGfm from "remark-gfm";
import { ByteLru } from "../relay/budget.ts";
import {
  containersTooCostly,
  lineNestsTooDeep,
  mayHoldAutolink,
  strikethroughTooCostly,
} from "./parse-cost.ts";

export const MAX_MARKDOWN_DEPTH = 100;

export type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  alt?: string | null;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: Record<string, unknown>;
};

export type CommonMarkScan = Readonly<{
  tree: MarkdownNode;
  /** The depth of the deepest node, with the root at 0. Past
   * `MAX_MARKDOWN_DEPTH`, it is `MAX_MARKDOWN_DEPTH + 1`. */
  depth: number;
  tooDeep: boolean;
  definitions: Map<string, string>;
  images: MarkdownNode[];
  links: MarkdownNode[];
}>;

/** `tooDeep` also marks text whose parse would take time that grows with the
 * square of its length; that text is not parsed. */
export type GfmParse = Readonly<{
  tree: Root;
  tooDeep: boolean;
  tableCells: number;
  imageCount: number;
}>;

const TOO_DEEP = Symbol("tooDeep");
const EMPTY_ROOT: Root = Object.freeze({
  type: "root" as const,
  children: [],
}) as Root;

export function isMarkdownTooDeep(error: unknown): boolean {
  return error === TOO_DEEP;
}

const TOO_MANY_CELLS = Symbol("tooManyCells");

export function isOverCellBudget(error: unknown): boolean {
  return error === TOO_MANY_CELLS;
}

/** Abort before recursive GFM transforms (such as `mdast-util-gfm-autolink-literal`'s
 * `findAndReplace` / `visitParents`) can overflow the stack on deeply nested input. */
export function abortIfTooDeep(tree: Root): Root {
  const pending: { node: MarkdownNode; depth: number }[] = [
    { node: tree as unknown as MarkdownNode, depth: 0 },
  ];
  while (pending.length) {
    const current = pending.pop();
    if (!current) continue;
    const { node, depth } = current;
    if (depth > MAX_MARKDOWN_DEPTH) throw TOO_DEEP;
    for (let index = (node.children?.length ?? 0) - 1; index >= 0; index--) {
      const child = node.children?.[index];
      if (child) pending.push({ node: child, depth: depth + 1 });
    }
  }
  return tree;
}

// Stateless micromark / mdast extension descriptors built once per module.
const GFM_EXTENSIONS = [gfm()];
const GFM_MDAST_EXTENSIONS = gfmFromMarkdown();
const GFM_OPTIONS: Options = {
  extensions: GFM_EXTENSIONS,
  mdastExtensions: [{ transforms: [abortIfTooDeep] }, ...GFM_MDAST_EXTENSIONS],
};
const GFM_TABLE_OPTIONS: Options = {
  extensions: [gfmTable()],
  mdastExtensions: [gfmTableFromMarkdown()],
};
const GFM_WITHOUT_AUTOLINK_OPTIONS: Options = {
  extensions: [
    gfmFootnote(),
    gfmStrikethrough(),
    gfmTable(),
    gfmTaskListItem(),
  ],
  mdastExtensions: [
    gfmFootnoteFromMarkdown(),
    gfmStrikethroughFromMarkdown(),
    gfmTableFromMarkdown(),
    gfmTaskListItemFromMarkdown(),
  ],
};

// AST entries hold deep node graphs (tens to hundreds of heap objects each).
// Charge entries by the larger of source bytes and estimated retained AST size
// (`nodes * BYTES_PER_AST_NODE`) so dense-markup payloads cannot retain tens of
// megabytes in the LRU, and keep total AST budgets tight for JSC GC pauses.
const COMMONMARK_CACHE_ENTRIES = 256;
const COMMONMARK_CACHE_BYTES = 512 * 1024;
const GFM_CACHE_ENTRIES = 64;
const GFM_CACHE_BYTES = 256 * 1024;
const GFM_TABLE_CACHE_ENTRIES = 64;
const GFM_TABLE_CACHE_BYTES = 128 * 1024;
const MAX_CACHE_ENTRY_BYTES = 64 * 1024;
const BYTES_PER_AST_NODE = 200;

const commonMarkCache = new ByteLru<CommonMarkScan>(
  COMMONMARK_CACHE_ENTRIES,
  COMMONMARK_CACHE_BYTES,
);
const commonMarkWeights = new WeakMap<CommonMarkScan, number>();
const gfmCache = new ByteLru<GfmParse>(GFM_CACHE_ENTRIES, GFM_CACHE_BYTES);
const gfmTableCache = new ByteLru<Root>(
  GFM_TABLE_CACHE_ENTRIES,
  GFM_TABLE_CACHE_BYTES,
);

function astWeight(contentLength: number, nodes: number): number {
  return Math.max(100 + contentLength, nodes * BYTES_PER_AST_NODE);
}

/** Whether a parse would take time that grows with the square of the text,
 * or with its length times its nesting: a line that nests past the depth
 * limit, lines that continue too many list items, or, in GFM, too much
 * strikethrough work. */
export const parseTooCostly = (content: string, gfm: boolean) =>
  lineNestsTooDeep(content, MAX_MARKDOWN_DEPTH) ||
  containersTooCostly(content) ||
  (gfm && strikethroughTooCostly(content));

/** Parse CommonMark once and extract definitions, links, images, and depth.
 * Returned scans are shared across callers and must be treated as read-only. */
export function parseCommonMark(content: string): CommonMarkScan {
  const cached = commonMarkCache.get(content);
  if (cached) return cached;
  // Past this, the tree is too deep, and the parse would take quadratic time.
  if (parseTooCostly(content, false))
    return Object.freeze({
      tree: { type: "root", children: [] },
      depth: MAX_MARKDOWN_DEPTH + 1,
      tooDeep: true,
      definitions: new Map(),
      images: [],
      links: [],
    });
  const tree = fromMarkdown(content) as unknown as MarkdownNode;
  const definitions = new Map<string, string>();
  const images: MarkdownNode[] = [];
  const links: MarkdownNode[] = [];
  const pending = [{ node: tree, depth: 0 }];
  let tooDeep = false;
  let deepest = 0;
  let nodes = 0;
  while (pending.length) {
    const current = pending.pop();
    if (!current) continue;
    nodes++;
    const { node, depth } = current;
    deepest = Math.max(deepest, depth);
    if (depth > MAX_MARKDOWN_DEPTH) {
      tooDeep = true;
      continue;
    }
    if (
      node.type === "definition" &&
      typeof node.identifier === "string" &&
      typeof node.url === "string" &&
      !definitions.has(node.identifier.toLowerCase())
    )
      definitions.set(node.identifier.toLowerCase(), node.url);
    if (node.type === "image" || node.type === "imageReference")
      images.push(node);
    if (node.type === "link" || node.type === "linkReference") links.push(node);
    for (let index = (node.children?.length ?? 0) - 1; index >= 0; index--) {
      const child = node.children?.[index];
      if (child) pending.push({ node: child, depth: depth + 1 });
    }
  }
  const scan: CommonMarkScan = Object.freeze({
    tree,
    depth: deepest,
    tooDeep,
    definitions,
    images,
    links,
  });
  // Too-deep scans stop descending at MAX_MARKDOWN_DEPTH, so their node count
  // is incomplete and every caller bails out on `tooDeep`; never cache them.
  const weight = astWeight(content.length, nodes);
  commonMarkWeights.set(scan, weight);
  if (!tooDeep && weight <= MAX_CACHE_ENTRY_BYTES)
    commonMarkCache.set(content, scan, weight);
  return scan;
}

const TOO_DEEP_GFM: GfmParse = Object.freeze({
  tree: EMPTY_ROOT,
  tooDeep: true,
  tableCells: 0,
  imageCount: 0,
});

/** Walk a GFM tree iteratively: its node count, its images and the cells its
 * tables render once every row is padded to its header's width, or
 * `undefined` past `maxDepth`. Tables anywhere count, including in
 * footnotes. */
export function measureTree(
  tree: Root,
  maxDepth = MAX_MARKDOWN_DEPTH,
):
  | Readonly<{ nodes: number; tableCells: number; imageCount: number }>
  | undefined {
  let tableCells = 0;
  let imageCount = 0;
  let nodes = 0;
  const pending: { node: MarkdownNode; depth: number }[] = [
    { node: tree as unknown as MarkdownNode, depth: 0 },
  ];
  while (pending.length) {
    const current = pending.pop();
    if (!current) continue;
    nodes++;
    const { node, depth } = current;
    if (depth > maxDepth) return undefined;
    if (node.type === "table") {
      tableCells +=
        (node.children?.[0]?.children?.length ?? 0) *
        (node.children?.length ?? 0);
    }
    if (node.type === "image" || node.type === "imageReference") imageCount++;
    for (let index = (node.children?.length ?? 0) - 1; index >= 0; index--) {
      const child = node.children?.[index];
      if (child) pending.push({ node: child, depth: depth + 1 });
    }
  }
  return { nodes, tableCells, imageCount };
}

// Over-match GFM task-list boxes, including line endings and blockquote
// markers split across lines (e.g. "- [\n  ] done" or "> - [\n> ] done").
const GFM_TASK_LIST = /\[(?:[xX]|[\s>]*)\]/;

/** Whether `content` contains any syntax that GFM extensions (tables,
 * strikethrough, footnotes, task lists, or literal autolinks) could parse
 * differently from plain CommonMark. */
function mayUseGfm(content: string): boolean {
  return (
    content.includes("~") ||
    content.includes("[^") ||
    mayHoldAutolink(content) ||
    (content.includes("-") &&
      (content.includes("|") || content.includes(":"))) ||
    GFM_TASK_LIST.test(content)
  );
}

/** Parse full GFM, with the parse's weight in the cache. */
function measuredGfm(content: string): [GfmParse, number] {
  if (!mayUseGfm(content)) {
    const scan = parseCommonMark(content);
    if (scan.tooDeep) return [TOO_DEEP_GFM, 100 + content.length];
    const parsed: GfmParse = Object.freeze({
      tree: scan.tree as unknown as Root,
      tooDeep: false,
      tableCells: 0,
      imageCount: scan.images.length,
    });
    return [parsed, commonMarkWeights.get(scan) ?? MAX_CACHE_ENTRY_BYTES + 1];
  }
  if (parseTooCostly(content, true))
    return [TOO_DEEP_GFM, 100 + content.length];
  let tree: Root;
  try {
    tree = fromMarkdown(content, GFM_OPTIONS);
  } catch (error) {
    if (error === TOO_DEEP) return [TOO_DEEP_GFM, 100 + content.length];
    throw error;
  }
  const measured = measureTree(tree);
  if (!measured) return [TOO_DEEP_GFM, 100 + content.length];
  const parsed: GfmParse = Object.freeze({
    tree,
    tooDeep: false,
    tableCells: measured.tableCells,
    imageCount: measured.imageCount,
  });
  return [parsed, astWeight(content.length, measured.nodes)];
}

/** Parse full GFM once, computing depth and expanded table cells iteratively.
 * Returned trees are shared and must be cloned before mutation. */
export function parseGfm(content: string): GfmParse {
  const cached = gfmCache.get(content);
  if (cached) return cached;
  const [parsed, weight] = measuredGfm(content);
  if (weight <= MAX_CACHE_ENTRY_BYTES) gfmCache.set(content, parsed, weight);
  return parsed;
}

/** Measure GFM without literal autolinks, for a check that renders nothing:
 * whether the tree goes past `maxDepth`, and the cells of its tables, also
 * past that depth. `undefined` for text whose parse would take quadratic
 * time. GFM's literal autolink parse can take time that grows with the
 * square of the text, such as for `www.a_` repeated. The tables are GFM's.
 * Only literal autolinks change the tree: GFM nests one a level deeper, and
 * one can take text that would start other syntax, which can then nest more
 * or less deeply. */
export function measureGfmWithoutAutolinks(content: string, maxDepth: number) {
  if (parseTooCostly(content, true)) return undefined;
  const tree = fromMarkdown(content, GFM_WITHOUT_AUTOLINK_OPTIONS);
  const measured = measureTree(tree, maxDepth);
  if (measured) return { tooDeep: false, tableCells: measured.tableCells };
  const all = measureTree(tree, Number.POSITIVE_INFINITY);
  return { tooDeep: true, tableCells: all?.tableCells ?? 0 };
}

/** Peek the GFM cache without parsing. */
export function peekGfm(content: string): GfmParse | undefined {
  return gfmCache.get(content);
}

/** Parse full GFM using singleton extensions without retaining ephemeral text
 * (such as placeholder-rewritten message bodies) in the shared raw cache.
 * Throws `TOO_DEEP` (matched by `isMarkdownTooDeep`) if nesting exceeds
 * `MAX_MARKDOWN_DEPTH`, either before or after GFM transforms, or the parse
 * would take quadratic time, and
 * `TOO_MANY_CELLS` (matched by `isOverCellBudget`) if its tables render more
 * than `cells` cells. */
function parseGfmEphemeral(content: string, cells: number): Root {
  if (!mayUseGfm(content)) {
    const cached = commonMarkCache.get(content);
    if (cached) {
      if (cached.tooDeep) throw TOO_DEEP;
      return cloneMdast(cached.tree as unknown as Root);
    }
    if (parseTooCostly(content, false)) throw TOO_DEEP;
    const tree = fromMarkdown(content);
    if (!measureTree(tree)) throw TOO_DEEP;
    return tree;
  }
  if (parseTooCostly(content, true)) throw TOO_DEEP;
  const tree = fromMarkdown(content, GFM_OPTIONS);
  const measured = measureTree(tree);
  if (!measured) throw TOO_DEEP;
  if (measured.tableCells > cells) throw TOO_MANY_CELLS;
  return tree;
}

/** Parse GFM tables without autolink literals, used by spoiler delimiter scanning. */
export function parseGfmTable(content: string): Root {
  const cached = gfmTableCache.get(content);
  if (cached) return cached;
  const tree = fromMarkdown(content, GFM_TABLE_OPTIONS);
  let nodes = 0;
  const pending: MarkdownNode[] = [tree as unknown as MarkdownNode];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    nodes++;
    for (let index = (node.children?.length ?? 0) - 1; index >= 0; index--) {
      const child = node.children?.[index];
      if (child) pending.push(child);
    }
  }
  const weight = astWeight(content.length, nodes);
  if (weight <= MAX_CACHE_ENTRY_BYTES) gfmTableCache.set(content, tree, weight);
  return tree;
}

/** Iterative shallow clone of an mdast tree so remark transforms can mutate
 * children, properties, and `data` without corrupting cached ASTs. */
function cloneMdast<T extends { children?: unknown[]; data?: unknown }>(
  root: T,
): T {
  const cloneNode = (node: Record<string, unknown>) => {
    const copy: Record<string, unknown> = { ...node };
    if (node.data && typeof node.data === "object")
      copy.data = { ...(node.data as Record<string, unknown>) };
    return copy;
  };
  const cloned = cloneNode(root as unknown as Record<string, unknown>);
  const stack: Record<string, unknown>[] = [cloned];
  while (stack.length) {
    const current = stack.pop();
    if (!current || !Array.isArray(current.children)) continue;
    const next = new Array<Record<string, unknown>>(current.children.length);
    for (let i = 0; i < current.children.length; i++) {
      const child = cloneNode(current.children[i] as Record<string, unknown>);
      next[i] = child;
      if (Array.isArray(child.children)) stack.push(child);
    }
    current.children = next;
  }
  return cloned as unknown as T;
}

/** Whether a profile's syntax plugins are exactly `[remarkGfm]`. */
export function isGfmOnlySyntax(syntax: readonly unknown[]): boolean {
  return syntax.length === 1 && syntax[0] === remarkGfm;
}

/** Whether a profile's syntax plugins include `remarkGfm`, alone or with
 * options. */
export const hasGfmSyntax = (syntax: readonly unknown[]) =>
  syntax.some(
    (plugin) =>
      plugin === remarkGfm ||
      (Array.isArray(plugin) && plugin[0] === remarkGfm),
  );

/** Remark plugin that supplies a pre-parsed mdast tree to `react-markdown`,
 * skipping `micromark` tokenization and `fromMarkdown` on cache hits. */
export function remarkCachedTree(this: { parser?: unknown }, tree: Root) {
  this.parser = () => cloneMdast(tree);
}

/** Remark plugin that parses GFM with module-singleton extensions without
 * cloning or populating the raw-document AST cache (used when the caller
 * already caches its final React output and no cached GFM tree exists).
 * `options.cells` is a table cell budget for the parse. */
export function remarkSingletonGfm(
  this: { parser?: unknown },
  options: Readonly<{ cells?: number }> = {},
) {
  const cells = options.cells ?? Number.POSITIVE_INFINITY;
  this.parser = (content: string) => parseGfmEphemeral(content, cells);
}
