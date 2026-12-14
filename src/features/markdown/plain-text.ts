import { ByteLru } from "../relay/budget";
import { scanMarkdown, visibleHtmlSource } from "../relay/message-content";
import { preparedMarkdown } from "../messages/markdown-preparation";
import { remarkSpoilers } from "../messages/remark-spoilers";
import { messageLinkParts } from "../messages/message-link-parts";
import { placeholderCharacters } from "../messages/placeholder-characters";
import { parseGfm } from "./parse-cache";

// An isolated surrogate is not valid Unicode; native JSON rejects it.
const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function normalizeText(value: string) {
  return value
    .replace(loneSurrogate, "\uFFFD")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function truncatePoints(normalized: string, limit: number) {
  if (!Number.isFinite(limit)) return normalized;
  const points = Array.from(normalized);
  return points.length > limit
    ? `${points.slice(0, limit - 1).join("")}…`
    : normalized;
}

export function shortText(value: string, limit: number) {
  return truncatePoints(normalizeText(value), limit);
}

type TextNode = {
  type: string;
  value?: string;
  url?: string;
  children?: TextNode[];
};
/** A link's text in place of a URL that reads as itself, or undefined to keep
 * the URL. */
type LinkText = (url: string) => string | undefined;

/** Each run of text between placeholder characters. */
const placeholderRuns = new RegExp(`[^${placeholderCharacters}]+`, "g");

/** `value` with each bare URL in it through `link`, as the conversation splits
 * text into links. A caller's placeholders are private-use characters, and
 * each ends a URL, as the protected part it holds does in the conversation. */
function textLinks(value: string, link: LinkText) {
  let result = "";
  let at = 0;
  for (const { 0: run, index: offset } of value.matchAll(placeholderRuns))
    messageLinkParts(run, undefined, (start, end, url) => {
      // Only a URL that reads as itself; a labelled or wrapped one keeps its
      // text.
      if (run.slice(start, end) !== url) return;
      const text = link(url);
      if (text === undefined) return;
      result += value.slice(at, offset + start) + text;
      at = offset + end;
    });
  return result + value.slice(at);
}

function prose(node: TextNode, link?: LinkText): string {
  if (node.type === "spoiler") return "[Spoiler]";
  if (node.type === "definition") return "";
  if (node.type === "html") return visibleHtmlSource(node.value ?? "");
  if (node.type === "image" || node.type === "imageReference") return "[Image]";
  if (node.type === "break" || node.type === "thematicBreak") return " ";
  if (link && node.type === "text" && node.value !== undefined)
    return textLinks(node.value, link);
  if (node.value !== undefined) return node.value;
  if (link && (node.type === "link" || node.type === "linkReference")) {
    // A label is its own text; only a link that reads as its URL resolves.
    const text = (node.children ?? []).map((child) => prose(child)).join("");
    return (text === node.url && link(text)) || text;
  }
  const separator = [
    "paragraph",
    "heading",
    "emphasis",
    "strong",
    "delete",
    "tableCell",
    "link",
    "linkReference",
  ].includes(node.type)
    ? ""
    : " ";
  return (node.children ?? [])
    .map((child) => prose(child, link))
    .join(separator);
}

export type PlainTextOptions = Readonly<{
  storedPreview?: boolean;
  /** Project GitHub Flavored Markdown the way document previews read it. */
  gfm?: boolean;
  /** The most characters kept; 200 unless given. */
  limit?: number;
}>;

export const PREVIEW_SOURCE_LIMIT = 4_096;

/** Text that contains no CommonMark syntax, spoilers, or BOM that could alter
 * flattened plain text. Allows `:`, `@`, `www.`, single `|`, and mid-line `=`
 * (which only matter to GFM or message rendering, not CommonMark flattening). */
const isPlainCommonMark = (content: string) =>
  !/(?![\n\r])\p{Cc}|[*_`[\]<>#\\&!~\ufeff]|\|\||^ *(?:[-+=]|\d+[.)])|^ {4}/mu.test(
    content,
  );

// Flattened normalized prose before limit truncation, so callers with different
// limits (e.g. 200 for inbox/notifications, 4000 for Finder/search) share work.
const plainTextCache = new ByteLru<string>(2_000, 2 * 1024 * 1024);

function cloneTextTree(node: TextNode): TextNode {
  return node.children
    ? { ...node, children: node.children.map(cloneTextTree) }
    : node;
}

type FlattenOptions = Readonly<{
  gfm: boolean;
  limit: number;
  truncated: boolean;
}>;

function flattenSource(bounded: string, options: FlattenOptions) {
  const { gfm, limit, truncated } = options;
  // A single pipe can be table syntax in GFM.
  if (isPlainCommonMark(bounded) && (!gfm || !bounded.includes("|")))
    return shortText(bounded, limit);
  const cacheKey = `${gfm ? "gfm" : ""}${truncated ? "1" : "0"}\0${bounded}`;
  const cached = plainTextCache.get(cacheKey);
  if (cached !== undefined) return truncatePoints(cached, limit);
  // Read the body as its conversation renders it, wrapped links repaired.
  let scan: ReturnType<typeof scanMarkdown> | undefined;
  const prepared = preparedMarkdown(bounded, (made) => {
    scan = made;
  });
  let normalized: string;
  if (prepared.kind === "plain") {
    normalized = "";
  } else {
    const common = scan ?? scanMarkdown(prepared.content);
    const extended = gfm ? parseGfm(prepared.content) : undefined;
    const projection = extended ?? common;
    if (projection.tooDeep) {
      normalized = "";
    } else if (!prepared.spoilerDelimiters.length) {
      normalized = normalizeText(prose(projection.tree));
    } else {
      normalized = redactSpoilers(
        prepared.content,
        common.tree,
        prepared.spoilerDelimiters,
        truncated,
        extended?.tree,
      );
    }
  }
  plainTextCache.set(
    cacheKey,
    normalized,
    100 + cacheKey.length + normalized.length,
  );
  return truncatePoints(normalized, limit);
}

/** Flattened, bounded prose; empty when nothing displayable remains.
 * Stored previews have lost code/escape provenance and may have been cut. */
export function plainText(content: string, options: PlainTextOptions = {}) {
  const limit = options.limit ?? 200;
  const gfm = options.gfm ?? false;
  // Cut the source on a whole code point, never between a surrogate pair.
  const end = /[\uD800-\uDBFF]/.test(content.charAt(PREVIEW_SOURCE_LIMIT - 1))
    ? PREVIEW_SOURCE_LIMIT - 1
    : PREVIEW_SOURCE_LIMIT;
  let bounded = content.slice(0, end);
  // Old flattened text cannot distinguish a real closing delimiter from
  // literal pipes inside the hidden text. Hide everything after its first
  // possible opener; newly saved redacted previews contain no such delimiter.
  const opener = options.storedPreview ? bounded.indexOf("||") : -1;
  if (opener >= 0) bounded = `${bounded.slice(0, opener)}[Spoiler]`;
  return flattenSource(bounded, {
    limit,
    gfm,
    truncated: content.length > end && bounded.includes("||"),
  });
}

/** Flatten GFM source that has already been bounded by its caller. */
export function gfmPlainText(
  content: string,
  options: Readonly<{ limit?: number; truncated?: boolean }> = {},
) {
  return flattenSource(content, {
    limit: options.limit ?? 200,
    gfm: true,
    truncated: options.truncated ?? false,
  });
}

function redactSpoilers(
  content: string,
  tree: TextNode,
  offsets: readonly number[],
  truncated: boolean,
  gfmTree?: TextNode,
) {
  // Protect only authored spoiler delimiters, using the renderer's source
  // rules. A collision-free text token survives Markdown decoding without
  // turning escaped pipes, code or table grammar into hidden content.
  // The fixed-width nonce keeps expansion bounded, and angle brackets
  // preserve punctuation flanking around emphasis delimiters.
  const used = new Set<number>();
  const inputs = [content, JSON.stringify(tree)];
  if (gfmTree) inputs.push(JSON.stringify(gfmTree));
  for (const input of inputs) {
    for (const [, digits] of input.matchAll(/<\uE000([0-9a-f]{4})>/g))
      used.add(Number.parseInt(digits ?? "", 16));
  }
  // The bounded input cannot contain all 65,536 markers.
  let nonce = 0;
  while (used.has(nonce)) nonce++;
  const delimiter = `<\uE000${nonce.toString(16).padStart(4, "0")}>`;
  let at = 0;
  const pieces: string[] = [];
  for (const offset of offsets) {
    pieces.push(content.slice(at, offset), delimiter);
    at = offset + 2;
  }
  pieces.push(content.slice(at));
  const source = pieces.join("");
  if (gfmTree) {
    const common = scanMarkdown(source);
    const extended = parseGfm(source);
    if (common.tooDeep || extended.tooDeep) return "";
    const scopes = spoilerScopes(
      common.tree,
      delimiter,
      offsets.length,
      truncated,
    );
    const sameScopes =
      scopes ===
      spoilerScopes(extended.tree, delimiter, offsets.length, truncated);
    const tree = scopes && sameScopes ? extended.tree : common.tree;
    return normalizeText(redactedProse(tree, delimiter, truncated));
  }
  return spoilerText(source, delimiter, {
    truncated,
    limit: Number.POSITIVE_INFINITY,
  });
}

/** Spoilers pair delimiters that share a parent. Compare the groups of
 * delimiters in source order before letting GFM split or wrap their text.
 * On a cut source, an unmatched delimiter hides through its parent's end,
 * which can move even when the group of delimiters is the same. */
function spoilerScopes(
  tree: TextNode,
  delimiter: string,
  expected: number,
  truncated: boolean,
) {
  const scopes: number[][] = [];
  let next = 0;
  const visit = (node: TextNode) => {
    const scope: number[] = [];
    for (const child of node.children ?? []) {
      if (child.type !== "text") {
        visit(child);
        continue;
      }
      const count = (child.value?.split(delimiter).length ?? 1) - 1;
      if (count > 0 && scope.length === 0) scopes.push(scope);
      for (let index = 0; index < count; index++) scope.push(next++);
    }
  };
  visit(tree);
  if (
    next !== expected ||
    (truncated && scopes.some((scope) => scope.length % 2))
  )
    return undefined;
  return JSON.stringify(scopes);
}

function redactedProse(
  tree: TextNode,
  delimiter: string,
  truncated: boolean,
  link?: LinkText,
) {
  // Never mutate the shared scanMarkdown or GFM tree in place.
  const mutable = cloneTextTree(tree);
  remarkSpoilers(delimiter, truncated)(mutable);
  return prose(mutable, link);
}

/** Flattened, bounded prose of `source`, where `delimiter` stands for each
 * authored spoiler delimiter; empty when it nests too deeply. */
export function spoilerText(
  source: string,
  delimiter: string,
  options: Readonly<{
    truncated?: boolean;
    limit?: number | undefined;
    /** Text for a URL that reads as itself, outside code; the URL when
     * undefined. */
    link?: LinkText | undefined;
  }> = {},
) {
  const { tree, tooDeep } = scanMarkdown(source);
  if (tooDeep) return "";
  if (!source.includes(delimiter))
    return shortText(prose(tree, options.link), options.limit ?? 200);
  return shortText(
    redactedProse(tree, delimiter, options.truncated ?? false, options.link),
    options.limit ?? 200,
  );
}
