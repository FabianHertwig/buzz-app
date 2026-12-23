import { fromMarkdown, type Options } from "mdast-util-from-markdown";
import type { Root } from "mdast";
import { scanMarkdown } from "../relay/message-content";
import {
  abortIfTooDeep,
  hasGfmSyntax,
  isGfmOnlySyntax,
  isMarkdownTooDeep,
  measureTree,
  parseGfm,
  parseTooCostly,
} from "./parse-cache";
import type { MarkdownProfile } from "./profiles";

/** Parse as remark-parse does under the profile's syntax plugins, without its
 * transforms, so every node the renderer will build is seen before any HAST
 * or React conversion. Past `MAX_MARKDOWN_DEPTH`, it throws (matched by
 * `isMarkdownTooDeep`) before the syntax's own recursive transforms run. */
export function parseForGuard(content: string, profile: MarkdownProfile): Root {
  if (isGfmOnlySyntax(profile.syntax)) return parseGfm(content).tree;
  const data: {
    micromarkExtensions?: NonNullable<Options["extensions"]>;
    fromMarkdownExtensions?: NonNullable<Options["mdastExtensions"]>;
  } = {};
  const processor = { data: () => data };
  for (const plugin of profile.syntax) {
    const [attach, ...options] = Array.isArray(plugin) ? plugin : [plugin];
    (attach as (this: typeof processor, ...options: unknown[]) => void).call(
      processor,
      ...options,
    );
  }
  return fromMarkdown(content, {
    extensions: data.micromarkExtensions,
    mdastExtensions: [
      { transforms: [abortIfTooDeep] },
      ...(data.fromMarkdownExtensions ?? []),
    ],
  });
}

/** Whether a document is within a screen's rendering budget: its size, then
 * its depth (before anything recursive), then limits that need the profile's
 * syntax. */
export function guardDocument(
  content: string,
  profile: MarkdownProfile,
  limits: Readonly<{ chars: number; cells?: number | undefined }>,
) {
  if (content.length > limits.chars) return false;
  if (isGfmOnlySyntax(profile.syntax)) {
    const parsed = parseGfm(content);
    if (parsed.tooDeep) return false;
    return limits.cells === undefined || parsed.tableCells <= limits.cells;
  }
  if (scanMarkdown(content).tooDeep) return false;
  // GFM with options or with other syntax parses here and in the renderer.
  if (hasGfmSyntax(profile.syntax) && parseTooCostly(content, true))
    return false;
  // The profile's syntax can nest deeper than CommonMark does, before its
  // transforms and after them: a literal autolink adds a level.
  let measured: ReturnType<typeof measureTree>;
  try {
    measured = measureTree(parseForGuard(content, profile));
  } catch (error) {
    if (isMarkdownTooDeep(error)) return false;
    throw error;
  }
  return (
    measured !== undefined &&
    (limits.cells === undefined || measured.tableCells <= limits.cells)
  );
}
