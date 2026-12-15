import {
  sessionScope,
  type SessionScope,
} from "../../features/agent-harness/session-scope";
import { compactAt } from "../../features/agents/compact-at";
import { launchModel } from "../../features/agents/model-routes";
import { PRESET } from "../../features/agents/recommended";

export type Config = {
  /** Empty follows Codex's voice default. Applies when the next seat starts. */
  voice?: string;
  model: string;
  effort: string;
  instructions: string;
  workspace: string;
  scope: SessionScope;
  /** Leaves Codex's Apps and plugins features to its own configuration
   * instead of turning them off. This device's only, as Apps follow its
   * Codex sign-in; never for protected agents. */
  apps?: true;
  /** The context size, in tokens, its threads compact at, when below
   * Codex's own; unset is Codex's default. This device's only. */
  compactAt?: string;
  /** On Recommended, whose model and thinking level runs replace these. */
  preset?: typeof PRESET;
  /** The MCP server list, from a revision the owner published. */
  mcpServers?: unknown;
  /** Why the list doesn't start: someone other than the owner wrote it. */
  mcpPaused?: string;
};
export type Model = {
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
};
/** Buzz owns model preferences; an unset choice follows Codex's
 * recommendation, as does a saved model route outside the turn it picks. */
export function resolveModel(selected: string, models: readonly Model[]) {
  return (
    launchModel(selected) || models.find((model) => model.isDefault)?.model
  );
}
/** A turn uses the first supported choice, then the selected model's default. */
export function resolveEffort(
  model: Model,
  ...choices: (string | undefined)[]
) {
  return (
    choices.find(
      (choice) =>
        choice &&
        model.supportedReasoningEfforts.some(
          (level) => level.reasoningEffort === choice,
        ),
    ) ?? model.defaultReasoningEffort
  );
}
export const defaults: Config = {
  model: "",
  effort: "",
  instructions: "",
  workspace: "~/.buzz",
  scope: "thread",
};
export function config(raw: unknown): Config {
  const value =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    ...(typeof value.voice === "string" && value.voice
      ? { voice: value.voice }
      : {}),
    model: typeof value.model === "string" ? value.model : "",
    effort: typeof value.effort === "string" ? value.effort : "",
    instructions:
      typeof value.instructions === "string" ? value.instructions : "",
    workspace:
      typeof value.workspace === "string" && value.workspace.trim()
        ? value.workspace.trim()
        : defaults.workspace,
    scope: sessionScope(value.scope),
    ...(value.apps === true ? { apps: true as const } : {}),
    ...(compactAt(value.compactAt)
      ? { compactAt: value.compactAt as string }
      : {}),
    ...(value.preset === PRESET ? { preset: PRESET } : {}),
    // The list, from a revision the owner published.
    ...(value.mcpServers !== undefined ? { mcpServers: value.mcpServers } : {}),
    ...(typeof value.mcpPaused === "string"
      ? { mcpPaused: value.mcpPaused }
      : {}),
  };
}
export const effortName = (effort: string) =>
  ({ xhigh: "Extra high", max: "Maximum", ultra: "Ultra" })[effort] ??
  `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`;

export const absoluteWorkspace = (path: string) =>
  path.trim().startsWith("/") || /^[A-Za-z]:[\\/]/.test(path.trim());

/** An absolute path, or one under the home directory written `~/…`, which the
 * process host expands. */
export const validWorkspace = (path: string) =>
  /^~(\/|$)/.test(path.trim()) || absoluteWorkspace(path);
