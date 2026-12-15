import { useState, useSyncExternalStore } from "react";
import { AgentConfigHistoryRow } from "../../features/agents/AgentConfigHistoryRow";
import type { ConfigBase } from "../../features/agents/community-config";
import type {
  Agent,
  Agents,
  RegisteredAgentType,
} from "../../features/agents/types";
import { Button } from "../../shared/design-system/ui/Button";
import { Input } from "../../shared/design-system/ui/Input";
import { Select } from "../../shared/design-system/ui/Select";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import { Textarea } from "../../shared/design-system/ui/Textarea";

type Tab =
  | "instructions"
  | "settings"
  | "history"
  | "teams"
  | `added:${string}`;

/** A self-hosted agent's synced config (NIP-AR): what its server reads.
 * Controls for this device (workspace, protection, activity) don't apply. */
export function RemoteAgentTabs({
  agents,
  agent,
  type,
}: {
  agents: Pick<
    Agents,
    "save" | "snapshot" | "subscribe" | "configHistory" | "addedTabs"
  >;
  agent: Agent;
  type: RegisteredAgentType | undefined;
}) {
  const schema = type?.syncedSettings?.schema;
  const items: { value: Tab; label: string }[] = [
    { value: "instructions", label: "Instructions" },
    ...(schema ? [{ value: "settings" as const, label: "Settings" }] : []),
    { value: "history", label: "History" },
    { value: "teams", label: "Teams" },
  ];
  // Plugin tabs that take a self-hosted agent, such as Attention.
  const added = agents.addedTabs().filter(({ key, when }) => {
    try {
      return when?.(agent) ?? false;
    } catch (error) {
      console.error(`Agent tab ${key} could not decide whether to show`, error);
      return false;
    }
  });
  for (const { key, title } of added)
    items.push({ value: `added:${key}`, label: title });
  const [tab, setTab] = useState<Tab>("instructions");
  return (
    <div className="flex flex-col gap-4">
      <Tabs
        variant="panel"
        label={`${agent.name} tabs`}
        value={tab}
        onValueChange={setTab}
        items={items}
      />
      {agent.configProblem && (
        <p role="alert" className="m-0 text-body-sm text-danger">
          {agent.configProblem}
        </p>
      )}
      {tab === "instructions" && <Instructions agents={agents} agent={agent} />}
      {tab === "settings" && schema && (
        <Settings agents={agents} agent={agent} schema={schema} />
      )}
      {tab === "history" && (
        <AgentConfigHistoryRow agents={agents} pubkey={agent.pubkey} />
      )}
      {tab === "teams" && <Teams agents={agents} agent={agent} />}
      {added.map(
        ({ key, component: Component }) =>
          tab === `added:${key}` && <Component key={key} agent={agent} />,
      )}
    </div>
  );
}

const fieldOf = (agent: Agent, name: string) => {
  const value = (agent.config as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" ? value : "";
};

/** A form over the agent's synced config: while clean it shows the config
 * as it arrives; the first edit pins the heads it was made over, and Save
 * revises those, so a stale edit conflicts instead of overwriting. */
function useDraft<T>(
  agents: Pick<Agents, "save">,
  agent: Agent,
  side: keyof ConfigBase,
  synced: T,
) {
  const [draft, setDraft] = useState<{
    value: T;
    base: ConfigBase | undefined;
  }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const edit = (value: T) =>
    setDraft({ value, base: draft ? draft.base : agent.configBase });
  const save = async (config: object) => {
    const base = draft?.base;
    setSaving(true);
    setError("");
    try {
      await agents.save(agent.key, { config, ...(base && { base }) });
      setDraft(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };
  return {
    value: draft ? draft.value : synced,
    dirty: !!draft,
    // Nothing to revise until its config has arrived here.
    locked: !!agent.configProblem || agent.configBase?.[side] === undefined,
    waiting: !agent.configProblem && agent.configBase?.[side] === undefined,
    edit,
    save,
    saving,
    error,
  };
}

function Waiting() {
  return (
    <p className="m-0 text-body-sm text-secondary">
      Waiting for its config to arrive from the relay…
    </p>
  );
}

function Instructions({
  agents,
  agent,
}: {
  agents: Pick<Agents, "save">;
  agent: Agent;
}) {
  const form = useDraft(
    agents,
    agent,
    "instructions",
    fieldOf(agent, "instructions"),
  );
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void form.save({
          ...(agent.config as object),
          instructions: form.value,
        });
      }}
    >
      <Textarea
        aria-label="Instructions"
        value={form.value}
        rows={10}
        disabled={form.locked}
        onChange={(event) => form.edit(event.target.value)}
      />
      {form.waiting && <Waiting />}
      <SaveRow
        saving={form.saving}
        error={form.error}
        disabled={form.locked || !form.dirty}
      />
    </form>
  );
}

function Settings({
  agents,
  agent,
  schema,
}: {
  agents: Pick<Agents, "save">;
  agent: Agent;
  schema: NonNullable<RegisteredAgentType["syncedSettings"]>["schema"];
}) {
  const form = useDraft(
    agents,
    agent,
    "settings",
    Object.fromEntries(
      Object.keys(schema).map((name) => [name, fieldOf(agent, name)]),
    ),
  );
  const values = form.value;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        // An empty field leaves the setting to the server's default.
        const set = Object.fromEntries(
          Object.entries(values).map(([name, value]) => [
            name,
            value || undefined,
          ]),
        );
        void form.save({ ...(agent.config as object), ...set });
      }}
    >
      {Object.entries(schema).map(([name, rule]) => (
        <div key={name} className="flex flex-col gap-1 text-label-sm">
          {name}
          {rule === "string" ? (
            <Input
              aria-label={name}
              value={values[name] ?? ""}
              disabled={form.locked}
              onChange={(event) =>
                form.edit({ ...values, [name]: event.target.value })
              }
            />
          ) : (
            <Select
              label={name}
              variant="compact"
              value={values[name] ?? ""}
              groups={[
                {
                  label: name,
                  options: rule.map((value) => ({ value, label: value })),
                },
              ]}
              disabled={form.locked}
              onValueChange={(value: string) =>
                form.edit({ ...values, [name]: value })
              }
            />
          )}
        </div>
      ))}
      {form.waiting && <Waiting />}
      <SaveRow
        saving={form.saving}
        error={form.error}
        disabled={form.locked || !form.dirty}
      />
    </form>
  );
}

function Teams({
  agents,
  agent,
}: {
  agents: Pick<Agents, "snapshot" | "subscribe">;
  agent: Agent;
}) {
  const snapshot = useSyncExternalStore(agents.subscribe, agents.snapshot);
  const teams = snapshot.teams.filter((team) =>
    team.members.includes(agent.pubkey),
  );
  return teams.length ? (
    <ul className="m-0 flex list-none flex-col gap-1 p-0 text-body-sm">
      {teams.map((team) => (
        <li key={team.id}>{team.name}</li>
      ))}
    </ul>
  ) : (
    <p className="m-0 text-body-sm text-secondary">
      Not on a team yet. Add it to one from Your teams.
    </p>
  );
}

function SaveRow({
  saving,
  error,
  disabled,
}: {
  saving: boolean;
  error: string;
  disabled: boolean;
}) {
  return (
    <>
      {error && (
        <p role="alert" className="m-0 text-body-sm text-danger">
          {error}
        </p>
      )}
      <Button
        type="submit"
        variant="primary"
        loading={saving}
        disabled={disabled}
      >
        Save
      </Button>
    </>
  );
}
