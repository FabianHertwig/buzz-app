import { withTimeout } from "../../plugins/timeout";
import type { Context } from "@deepseek-ai/cordis";
import { createContributions } from "../../plugins/contributions";

/** One step of an agent's current turn, as its harness recorded it. */
export type AgentTurnEntry = Readonly<{
  role: "user" | "assistant" | "tool_call" | "tool_result";
  text: string;
}>;
/** Trusted routing supplied by the harness adapter, never by hook input. */
export type AgentHookContext = Readonly<{
  agent: string;
  /** The agent's public key. */
  pubkey: string;
  session: string;
  /** The Buzz conversation the turn is in: a channel and, in a thread, its
   * root. Absent for a one-off turn and harnesses that don't say. */
  conversation?: Readonly<{ channelId: string; root?: string }>;
  /** The current turn from its latest user prompt, read on first call from
   * the harness's own transcript once that is verified to belong to
   * `session`. Long entries keep their end and the oldest are dropped, to at
   * most 100 entries and about 50 KB. Undefined when the transcript can't be
   * read or verified; absent when the harness keeps none. */
  turn?: () => Promise<readonly AgentTurnEntry[] | undefined>;
}>;
/** Event names, input and output formats belong to the selected agent type. */
export type AgentHook = Readonly<{
  id: string;
  harness: string;
  event: string;
  run(input: unknown, context: AgentHookContext): unknown | Promise<unknown>;
}>;

export function createAgentHooks(root: Context) {
  const contributions = createContributions<AgentHook>(root);
  return {
    register(ctx: Context, hook: AgentHook) {
      if (!ctx.pluginOwner?.agentHooks?.includes(hook.harness))
        throw new Error(`Declare host.agentHooks access for ${hook.harness}`);
      if (!hook.event.trim() || typeof hook.run !== "function")
        throw new Error("A hook needs an event and callback");
      contributions.register(ctx, hook);
    },
    validate(
      types: readonly {
        key: string;
        hooks?: Readonly<{ events: readonly string[] }>;
      }[],
    ) {
      for (const hook of contributions.snapshot()) {
        const type = types.find((type) => type.key === hook.harness);
        if (type && !type.hooks?.events.includes(hook.event))
          console.warn(
            "Unsupported agent hook",
            hook.key,
            hook.harness,
            hook.event,
          );
      }
    },
    /** Adapters compose results in their own native format. Look up handlers on
     * every event so enabling or removing a plugin needs no process restart. */
    handlers(harness: string, event: string) {
      return contributions
        .snapshot()
        .filter((hook) => hook.harness === harness && hook.event === event)
        .sort((a, b) => a.key.localeCompare(b.key));
    },
  };
}

export type AgentHookDispatchOptions = Readonly<{
  accepts(output: unknown): boolean;
  milliseconds: number;
  /** Label native output using the registered owner, independently of payload. */
  compose?(output: unknown, pluginId: string): unknown;
}>;

/** Adapters supply native response acceptance and an event-wide time budget. */
export function dispatchAgentHooks(
  hooks: readonly (AgentHook & { pluginId: string })[],
  input: unknown,
  context: AgentHookContext,
  accepts: (output: unknown) => boolean,
  milliseconds: number,
  compose?: AgentHookDispatchOptions["compose"],
): Promise<unknown> {
  const deadline = Date.now() + milliseconds;
  const message = "Agent hook dispatch timed out";
  return withTimeout(
    (async () => {
      const errors: unknown[] = [];
      for (const hook of hooks) {
        if (Date.now() >= deadline) throw new Error(message);
        try {
          const output = await hook.run(input, context);
          if (accepts(output))
            return compose ? compose(output, hook.pluginId) : output;
        } catch (error) {
          console.warn("Agent hook failed", hook.id, error);
          errors.push(error);
        }
      }
      if (errors.length) throw errors[0];
      return undefined;
    })(),
    message,
    milliseconds,
  );
}
