import { scopedToolCatalog } from "../../features/agents/scoped-tool-catalog";
import { withTimeout } from "../../plugins/timeout";

/** Experimental: one catalog per harness-owned Codex thread, never selected by
 * model input. Failure leaves the caller to use the ordinary model path. */
export function mcpSchemaCatalog(rpc: {
  request(method: string, params: unknown): Promise<unknown>;
}) {
  return scopedToolCatalog(async (threadId) => {
    try {
      const response = await withTimeout(
        rpc.request("mcpServerStatus/list", { threadId, detail: "full" }),
        "MCP catalog timed out",
        2000,
      );
      if (
        !response ||
        typeof response !== "object" ||
        !Array.isArray((response as { data?: unknown }).data)
      )
        return undefined;
      // A partial listing cannot safely describe the available decision space.
      // Until pagination is supported, use the ordinary model path instead.
      if ((response as { nextCursor?: unknown }).nextCursor != null)
        return undefined;
      const servers = (response as { data: unknown[] }).data.flatMap(
        (value) => {
          if (!value || typeof value !== "object") return [];
          const server = value as { name?: unknown; tools?: unknown };
          if (
            typeof server.name !== "string" ||
            !server.tools ||
            typeof server.tools !== "object" ||
            Array.isArray(server.tools)
          )
            return [];
          // Only explicitly read-only tools are eligible for the generic picker.
          // Exclude unrelated metadata and schemas before applying the size limit.
          const tools = Object.fromEntries(
            Object.entries(server.tools).flatMap(([name, raw]) => {
              if (!raw || typeof raw !== "object" || Array.isArray(raw))
                return [];
              const tool = raw as {
                description?: unknown;
                inputSchema?: unknown;
                outputSchema?: unknown;
                annotations?: {
                  readOnlyHint?: unknown;
                  destructiveHint?: unknown;
                };
              };
              // Keep ineligible names to detect collisions after Codex normalization.
              const readOnly =
                tool.annotations?.readOnlyHint === true &&
                tool.annotations.destructiveHint !== true;
              if (!readOnly) return [[name, {}]];
              const base = {
                description:
                  typeof tool.description === "string"
                    ? tool.description.slice(0, 300)
                    : "",
                inputSchema: tool.inputSchema,
                annotations: tool.annotations,
              };
              const withOutput = { ...base, outputSchema: tool.outputSchema };
              const candidate =
                tool.outputSchema &&
                typeof tool.outputSchema === "object" &&
                !Array.isArray(tool.outputSchema) &&
                new TextEncoder().encode(JSON.stringify(withOutput)).length <=
                  4000
                  ? withOutput
                  : base;
              // Omit unwieldy schemas from automatic selection but retain the name.
              if (
                new TextEncoder().encode(JSON.stringify(candidate)).length >
                4000
              )
                return [[name, {}]];
              return [[name, candidate]];
            }),
          );
          return [{ name: server.name, tools }];
        },
      );
      const json = JSON.stringify(servers);
      if (new TextEncoder().encode(json).length > 200_000) return undefined;
      return JSON.parse(json) as unknown[];
    } catch {
      return undefined;
    }
  });
}
