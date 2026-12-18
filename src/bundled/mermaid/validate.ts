import type { RenderOptions } from "pele/lazy";
import type { CodeBlockValidator } from "../../features/markdown/code-fences";

// Diagrams are untrusted message content: no navigation out of the
// conversation and no network fetches. Drawing runs on the main thread, and
// Pele's 4M-character output default admits SVGs with tens of thousands of
// elements, so cap output length well above real diagrams (a 150-node
// flowchart draws about 80k characters). Shared by MermaidDiagram and buzz-mcp.
export const MERMAID_RENDER_OPTIONS = {
  links: false,
  images: false,
  outputLimit: 250_000,
} as const satisfies RenderOptions;

export const mermaidValidator: CodeBlockValidator = {
  id: "mermaid",
  title: "Mermaid diagram",
  matches: (language) => language.toLowerCase() === "mermaid",
  async validate(code) {
    if (!code.trim()) return "Empty mermaid code block.";
    try {
      const { renderAsync } = await import("pele/lazy");
      await renderAsync(code, MERMAID_RENDER_OPTIONS);
      return undefined;
    } catch (error) {
      return error instanceof Error
        ? error.message
        : "This diagram couldn't be drawn.";
    }
  },
};
