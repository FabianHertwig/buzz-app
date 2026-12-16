import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import type {
  Agent,
  Agents,
  RegisteredAgentType,
} from "../../features/agents/service";
import { AgentTabs } from "./AgentTabs";

export function renderAgentSettings(
  settingsContent: ReactNode,
  component: (props: { settingsContent?: ReactNode }) => ReactNode = () => null,
) {
  const agent = {
    key: "ab".repeat(32),
    pubkey: "ab".repeat(32),
    name: "Ada",
    place: "here",
    type: "test",
    owner: "c".repeat(64),
    relay: "wss://example.com",
    config: {},
    attention: {},
    skipped: {},
    timers: {},
    attentionEnabled: true,
  } satisfies Agent;
  const type = {
    tabs: [
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        splitSettings: true,
        component,
      },
    ],
  } as unknown as RegisteredAgentType;
  const agents = {
    subscribe: () => () => {},
    classifier: () => "unavailable",
    memberships: () => [],
    configHistory: () => undefined,
    memoryEditable: () => false,
    addedTabs: () => [],
    registerTab: () => {},
    controlAttention: () => {},
  } as unknown as Agents;
  return render(
    <AgentTabs
      agents={agents}
      agent={agent}
      type={type}
      channels={[]}
      settingsHost={{}}
      memories={undefined}
      showSettings
      settingsContent={settingsContent}
    />,
  );
}
