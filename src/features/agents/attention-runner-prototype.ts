import { appClient } from "../../buzz-mcp/app-client";
import type { Context } from "../../buzz-mcp/client";
import { errorText } from "../../buzz-mcp/rpc";
import { callSessionTool, sessionTools } from "../../buzz-mcp/session-tools";
import type { Reply } from "../../buzz-mcp/tools";
import { abortable } from "../agent-harness/core-memory";
import { canonical } from "./attention-objects";
import type { Agent, AgentHandle } from "./service";

const tools = sessionTools().flatMap(({ load: _, ...tool }) => {
  if (tool.name === "read") return [tool];
  if (tool.name !== "send") return [];
  const {
    path: _path,
    files: _files,
    final: _final,
    ...properties
  } = tool.inputSchema.properties as Record<string, unknown>;
  return [
    {
      ...tool,
      description: "Post inline text to a Buzz conversation.",
      inputSchema: {
        ...tool.inputSchema,
        properties,
        required: ["audience", "text"],
      },
    },
  ];
});

type ToolCall = Readonly<{
  id: string;
  name: string;
  arguments: Readonly<Record<string, unknown>>;
}>;

type ToolExchange = Readonly<{
  call: ToolCall;
  result: { ok: true; value: Reply } | { ok: false; error: string };
}>;

type Complete = (
  request: Readonly<{
    sessionId: string;
    instructions: string;
    tools: typeof tools;
    history: readonly ToolExchange[];
    signal: AbortSignal;
  }>,
) => Promise<ToolCall | undefined>;

/** Supplied only by the controlled integration fixture until Buzz has an
 * authorized inference route for the selected harness model and account. */
export type AttentionPrototypeRoute = (
  input: Readonly<{
    agent: Agent;
    model: string;
    effort?: string;
    signal: AbortSignal;
  }>,
) => Complete | undefined;

/** What the test-only host supplies: the scripted route, and the relay
 * authority every agent session's tool client checks sends against. */
export type AttentionPrototype = Readonly<{
  route: AttentionPrototypeRoute;
  authority(agent: Agent): Readonly<{
    relayAuthor: string | undefined;
    signingAuthority: string | null;
  }>;
}>;

export async function runAttentionPrototype(
  complete: Complete,
  agent: AgentHandle,
  authority: () => ReturnType<AttentionPrototype["authority"]>,
  context: Context,
  instructions: string,
  signal: AbortSignal,
  current: () => boolean,
) {
  const sessionId = crypto.randomUUID();
  const history: ToolExchange[] = [];
  /** A call ID names one attempt. Within a wake, repeating an ID with the same
   * arguments replays its outcome, failure included, without another publish
   * attempt. A new ID is a new attempt and can publish again, so a send whose
   * acknowledgement was lost leaves delivery uncertain. */
  const calls = new Map<string, { request: string; result: Promise<Reply> }>();
  let published = false;
  const check = () => {
    signal.throwIfAborted();
    if (!current())
      throw new Error("This Attention wake is no longer current.");
  };
  /** False once the wake went stale after a confirmed send: it is done. */
  const proceed = () => {
    if (published && !signal.aborted && !current()) return false;
    check();
    return true;
  };
  const unavailable = async () => {
    throw new Error("Only Buzz messages are available in an Attention wake.");
  };
  const client = () =>
    appClient(agent, {
      ...authority(),
      check,
      signal,
      read: unavailable,
      memories: unavailable,
    });
  const attempt = async (call: ToolCall) => {
    if (call.name !== "read" && call.name !== "send")
      throw new Error("Only Buzz read and send are available in this wake.");
    if (
      call.name === "send" &&
      ("path" in call.arguments || "files" in call.arguments)
    )
      throw new Error("Attention can send inline message text only.");
    return callSessionTool(client, context, call.name, call.arguments);
  };
  while (proceed()) {
    const call = await abortable(
      complete({
        sessionId,
        instructions,
        tools: structuredClone(tools),
        history: structuredClone(history),
        signal,
      }),
      signal,
    );
    if (!call || !proceed()) return;
    try {
      if (!call.id) throw new Error("Attention tool calls must have an ID.");
      const request = JSON.stringify([call.name, canonical(call.arguments)]);
      const previous = calls.get(call.id);
      if (previous && previous.request !== request)
        throw new Error(
          "The tool call ID was already used with other arguments.",
        );
      const result = previous?.result ?? attempt(call);
      calls.set(call.id, { request, result });
      const value = await abortable(result, signal);
      history.push({ call, result: { ok: true, value } });
      if (call.name === "send") published = true;
    } catch (error) {
      history.push({ call, result: { ok: false, error: errorText(error) } });
    }
  }
}
