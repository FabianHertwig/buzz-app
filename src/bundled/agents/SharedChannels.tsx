import { useContext, useState } from "react";
import { SettingsRevision } from "../../features/agents/tabs";
import type { Agent, Agents } from "../../features/agents/service";
import type { SharedChannels } from "../../features/agents/agent-config";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import {
  SettingsGroup,
  SettingsGroupExpand,
} from "../../shared/design-system/ui/SettingsGroup";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";

export function AgentSharedChannels({
  agent,
  agents,
  changingHarness,
}: {
  agent: Agent;
  agents: Agents;
  changingHarness: boolean;
}) {
  const onRevision = useContext(SettingsRevision);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const { minimizeMentions = false, keepExpandedForOwner = false } =
    agent.sharedChannels ?? {};
  async function save(value: SharedChannels) {
    if (!agents.setSharedChannels) return;
    setSaving(true);
    setError(undefined);
    try {
      await agents.setSharedChannels(agent.key, value, onRevision);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Couldn’t save shared channel settings.",
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="mt-section-gap">
      <InlineHeader title="Shared channels" level={4} />
      <SettingsGroup>
        <SwitchPreferenceRow
          label="Minimize my mentions"
          description={
            changingHarness
              ? "Save or discard your harness change before updating these settings."
              : "Send your top-level messages tagging this agent as minimized in channels with other people. DMs, Solo chats, and thread replies are unchanged."
          }
          checked={minimizeMentions}
          disabled={saving || changingHarness}
          onCheckedChange={(checked) =>
            void save({ minimizeMentions: checked, keepExpandedForOwner })
          }
        />
        <SettingsGroupExpand open={minimizeMentions}>
          <SwitchPreferenceRow
            label="Keep expanded for me"
            description="Show these minimized mention messages in full for you while everyone else sees them minimized."
            checked={keepExpandedForOwner}
            disabled={saving || changingHarness}
            onCheckedChange={(checked) =>
              void save({ minimizeMentions, keepExpandedForOwner: checked })
            }
          />
        </SettingsGroupExpand>
      </SettingsGroup>
      {error && (
        <p role="alert" className="mt-2 text-body-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
