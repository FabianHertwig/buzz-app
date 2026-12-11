import { useState } from "react";
import { AgentConfigHistoryRow } from "../../features/agents/AgentConfigHistoryRow";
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

type Tab = "instructions" | "settings" | "history" | "teams";

/** A self-hosted agent's synced config (NIP-AR): what its server reads.
 * Controls for this device (workspace, protection, activity) don't apply. */
export function RemoteAgentTabs({
  agents,
  agent,
  type,
}: {
  agents: Pick<Agents, "save" | "snapshot" | "subscribe" | "configHistory">;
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
    </div>
  );
}

const fieldOf = (agent: Agent, name: string) => {
  const value = (agent.config as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" ? value : "";
};

/** Saves `config` as the next revision of the heads the tab opened. */
function useSave(agents: Pick<Agents, "save">, agent: Agent) {
  const [base] = useState(agent.configBase);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const save = async (config: object) => {
    setSaving(true);
    setError("");
    try {
      await agents.save(agent.key, { config, ...(base && { base }) });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };
  return { save, saving, error };
}

function Instructions({
  agents,
  agent,
}: {
  agents: Pick<Agents, "save">;
  agent: Agent;
}) {
  const [text, setText] = useState(() => fieldOf(agent, "instructions"));
  const { save, saving, error } = useSave(agents, agent);
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save({ ...(agent.config as object), instructions: text });
      }}
    >
      <Textarea
        aria-label="Instructions"
        value={text}
        rows={10}
        onChange={(event) => setText(event.target.value)}
      />
      <SaveRow
        saving={saving}
        error={error}
        disabled={text === fieldOf(agent, "instructions")}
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
  const [values, setValues] = useState(() =>
    Object.fromEntries(
      Object.keys(schema).map((name) => [name, fieldOf(agent, name)]),
    ),
  );
  const { save, saving, error } = useSave(agents, agent);
  const changed = Object.entries(values).some(
    ([name, value]) => value !== fieldOf(agent, name),
  );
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
        void save({ ...(agent.config as object), ...set });
      }}
    >
      {Object.entries(schema).map(([name, rule]) => (
        <div key={name} className="flex flex-col gap-1 text-label-sm">
          {name}
          {rule === "string" ? (
            <Input
              aria-label={name}
              value={values[name] ?? ""}
              onChange={(event) =>
                setValues({ ...values, [name]: event.target.value })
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
              onValueChange={(value: string) =>
                setValues({ ...values, [name]: value })
              }
            />
          )}
        </div>
      ))}
      <SaveRow saving={saving} error={error} disabled={!changed} />
    </form>
  );
}

function Teams({
  agents,
  agent,
}: {
  agents: Pick<Agents, "snapshot">;
  agent: Agent;
}) {
  const teams = agents
    .snapshot()
    .teams.filter((team) => team.members.includes(agent.pubkey));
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
