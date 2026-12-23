import { mermaidValidator } from "../bundled/mermaid/validate";
import {
  type CodeBlockValidator,
  validateCodeBlocks,
} from "../features/markdown/code-fences";

/** Headless validators for bundled `registerCodeBlock` plugins. Add a validator
 * here when a bundled code-block renderer should reject invalid blocks before
 * `buzz-mcp` publishes them. */
export const BUNDLED_CODE_BLOCK_VALIDATORS: readonly CodeBlockValidator[] = [
  mermaidValidator,
];

/** Validates fenced code blocks in `markdown` against bundled code-block
 * validators before publishing. */
export function checkCodeBlocks(markdown: string): Promise<void> {
  return validateCodeBlocks(markdown, BUNDLED_CODE_BLOCK_VALIDATORS);
}
