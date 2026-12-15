import type { Root, RootContent } from "mdast";
import { parseGfm } from "./parse-cache";

export type CodeFenceBlock = Readonly<{
  language: string;
  code: string;
}>;

/** Headless validator paired with a `CodeBlockRenderer` so `buzz-mcp` can
 * reject broken fenced blocks before publishing using the same rules as the UI. */
export type CodeBlockValidator = Readonly<{
  id: string;
  title: string;
  matches(language: string): boolean;
  /** Returns a plain-text error message when `code` would fail to render,
   * or `undefined` when valid. */
  validate(code: string): Promise<string | undefined> | string | undefined;
}>;

/** Extracts fenced code blocks that name a language using the same GFM parser
 * and depth guard (`parseGfm`) as `MessageMarkdown` and `MarkdownDocument`. */
export function extractCodeFences(markdown: string): CodeFenceBlock[] {
  // Indented code blocks have no info string, so a language-tagged block must
  // use a backtick or tilde fence.
  if (!/(?:`{3}|~{3})/.test(markdown)) return [];
  const parsed = parseGfm(markdown);
  if (parsed.tooDeep) return [];
  const blocks: CodeFenceBlock[] = [];
  const stack: Array<Root | RootContent> = [parsed.tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === "code" && node.lang) {
      blocks.push({ language: node.lang, code: node.value });
      continue;
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i];
        if (child) stack.push(child as RootContent);
      }
    }
  }
  return blocks;
}

/** Validates every fenced code block in `markdown` matched by `validators`.
 * Throws an actionable recovery hint when any block would fail to render. */
export async function validateCodeBlocks(
  markdown: string,
  validators: readonly CodeBlockValidator[],
): Promise<void> {
  if (!validators.length) return;
  const fences = extractCodeFences(markdown);
  if (!fences.length) return;

  const matched: Array<{ validator: CodeBlockValidator; code: string }> = [];
  for (const fence of fences) {
    const validator = validators.find((candidate) =>
      candidate.matches(fence.language),
    );
    if (validator) matched.push({ validator, code: fence.code });
  }
  if (!matched.length) return;

  const failures: Array<{ title: string; index: number; message: string }> = [];
  for (let i = 0; i < matched.length; i++) {
    const entry = matched[i];
    if (!entry) continue;
    const message = await entry.validator.validate(entry.code);
    if (message) {
      failures.push({
        title: entry.validator.title,
        index: i + 1,
        message,
      });
    }
  }
  if (!failures.length) return;

  const details = failures
    .map(({ title, index, message }) => {
      const label = matched.length === 1 ? title : `${title} #${index}`;
      return `${label} failed to render:\n${message}`;
    })
    .join("\n\n");
  throw new Error(
    `${details}\n\nNothing was published. Fix the syntax (or use a plain code fence if you meant to quote invalid syntax) and retry.`,
  );
}
