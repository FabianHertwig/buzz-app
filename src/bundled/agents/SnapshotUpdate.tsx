// Import as: a snapshot file makes a new agent, or updates one of yours in
// place, keeping its key, chats and channels.
import { plural } from "../../features/agents/attention";
import type { Agent } from "../../features/agents/service";
import type { SnapshotUpdate } from "../../features/agents/snapshot-update";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { Select } from "../../shared/design-system/ui/Select";

/** The agent a file most likely updates: the only one with its name. */
export function sameNamed(agents: readonly Agent[], name: string) {
  const named = agents.filter((agent) => agent.name === name);
  return named.length === 1 ? named[0]?.key : undefined;
}

/** Chooses a new agent (`""`) or the key of one of `agents` to update. */
export function ImportTarget({
  agents,
  value,
  disabled,
  onChange,
}: {
  agents: readonly Agent[];
  value: string;
  disabled: boolean;
  onChange(key: string): void;
}) {
  return (
    <PreferenceRow
      title="Import as"
      trailing={
        <Select
          label="Import as"
          variant="compact"
          align="end"
          value={value}
          disabled={disabled}
          groups={[
            { label: "", options: [{ value: "", label: "New agent" }] },
            {
              label: "Update",
              options: agents.map((agent) => ({
                value: agent.key,
                label: agent.name,
              })),
            },
          ]}
          onValueChange={onChange}
        />
      }
    />
  );
}

/** What updating `name` from the file changes, as one line to review. */
export function UpdateChanges({
  name,
  plan,
}: {
  name: string;
  plan: SnapshotUpdate;
}) {
  const { fields, attention, modelDiffers } = plan;
  const parts = [...fields, ...(attention ? attentionParts(attention) : [])];
  const lines = [
    parts.length
      ? `Updates ${name}'s ${parts.join(", ")}. Its key, chats and channels stay.`
      : `${name} already matches this file.`,
    !attention &&
      "The file has no attention, so its Interests and watches stay as they are.",
    modelDiffers &&
      "The file names another model; change it in the agent's Settings.",
  ].filter(Boolean);
  return <p className="m-0 text-body-sm text-secondary">{lines.join(" ")}</p>;
}

function attentionParts({
  added,
  changed,
  removed,
}: NonNullable<SnapshotUpdate["attention"]>) {
  return [
    added.length && `adds ${objects(added)}`,
    changed.length && `replaces ${objects(changed)}`,
    removed.length && `removes ${objects(removed)}`,
  ].filter((part): part is string => !!part);
}

/** Attention slugs counted by kind, such as "1 Interest and 2 watches". */
function objects(slugs: readonly string[]) {
  const interests = slugs.filter((slug) => slug.startsWith("interest/")).length;
  const watches = slugs.length - interests;
  return [
    interests && plural(interests, "Interest"),
    watches && plural(watches, "watch"),
  ]
    .filter(Boolean)
    .join(" and ");
}
