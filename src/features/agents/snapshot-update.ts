// Updating an agent you have from a snapshot file, keeping its key, chats and
// channels: the file's name, instructions and any picture replace the agent's, and
// the file's attention, when it has the field, becomes the agent's attention.
// The rest of its config, its harness and its model stay as they are.
import type { AttentionValue } from "./attention";
import {
  shareable,
  type SharedDefinition,
  type SnapshotDefinition,
} from "./agent-share";
import type { Agent, AgentChange, RegisteredAgentType } from "./service";

/** What updating `agent` from a snapshot changes. */
export type SnapshotUpdate = Readonly<{
  change: AgentChange;
  /** "name", "picture" and "instructions", for those that differ. */
  fields: readonly string[];
  /** Attention slugs by what the update does to them; absent when the file
   * has no attention, which leaves the agent's as it is. */
  attention?: Readonly<{
    added: readonly string[];
    changed: readonly string[];
    removed: readonly string[];
  }>;
  /** The file names another runtime or model than the agent uses. */
  modelDiffers: boolean;
}>;

/** The change that makes `agent` match `shared`, with `instructions` as the
 * owner left them in the dialog. Throws when it can't be applied as shown. */
export function snapshotUpdate(
  agent: Agent,
  type: RegisteredAgentType,
  shared: SnapshotDefinition,
  instructions: string,
): SnapshotUpdate {
  const { adopt } = type;
  if (!adopt)
    throw new Error(`${type.title} agents have no instructions to set`);
  // The update replaces attention, so it must start from the current one.
  const stale = agent.attentionProblem ?? agent.attentionPending;
  if (shared.attention && stale)
    throw new Error(
      `${agent.name}'s attention hasn't loaded yet, so it can't be replaced. Try again in a moment.`,
    );
  const own = shareable(agent, type);
  const fields = changedFields(own, { ...shared, instructions });
  const attention = shared.attention && attentionChanges(agent, shared);
  const change: AgentChange = {
    ...(fields.includes("name") && { name: shared.name }),
    ...(fields.includes("picture") && { picture: shared.picture }),
    ...(fields.includes("instructions") && {
      config: adopt({ instructions }, agent.config),
      ...(agent.configBase && { base: agent.configBase }),
    }),
    ...(attention && {
      attention: attention.values,
      attentionExpected: agent.attention,
    }),
  };
  return {
    change,
    fields,
    ...(attention && { attention: attention.summary }),
    modelDiffers: !sameModel(own, shared),
  };
}

/** The profile and instruction fields `wanted` would change. */
function changedFields(own: SharedDefinition, wanted: SharedDefinition) {
  return [
    own.name !== wanted.name && "name",
    // A file without a picture, as one written from Git, keeps the agent's.
    !!wanted.picture && own.picture !== wanted.picture && "picture",
    own.instructions !== wanted.instructions && "instructions",
  ].filter((field): field is string => !!field);
}

function sameModel(a: SharedDefinition, b: SharedDefinition) {
  return (
    a.runtime === b.runtime &&
    a.model === b.model &&
    (a.provider ?? "") === (b.provider ?? "")
  );
}

/** The writes that make the agent's attention the file's: objects only the
 * agent has are removed, and the file's are written unless the agent already
 * has them, so an unchanged timer keeps its schedule. */
function attentionChanges(agent: Agent, shared: SnapshotDefinition) {
  const wanted = shared.attention ?? {};
  const values: Record<string, AttentionValue | null> = {};
  const added: string[] = [];
  const changed: string[] = [];
  for (const [slug, value] of Object.entries(wanted)) {
    const current = Object.hasOwn(agent.attention, slug)
      ? agent.attention[slug]
      : undefined;
    if (current && samePortable(current.value, value)) continue;
    values[slug] = value;
    (current ? changed : added).push(slug);
  }
  const removed = Object.keys(agent.attention).filter(
    (slug) => !Object.hasOwn(wanted, slug),
  );
  for (const slug of removed) values[slug] = null;
  return { values, summary: { added, changed, removed } };
}

/** Whether two values are the same apart from when the watch was armed. */
function samePortable(a: AttentionValue, b: AttentionValue) {
  return canonical(portable(a)) === canonical(portable(b));
}

function portable(value: AttentionValue) {
  const {
    armed_at: _,
    since: __,
    ...rest
  } = value as AttentionValue & { armed_at?: number; since?: number };
  return rest;
}

/** JSON with object keys sorted, so key order doesn't count as a change. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}
