import { useSyncExternalStore } from "react";
import type { PluginModule } from "../../plugins/api";
import type { Agents } from "../../features/agents/service";
import type { Navigation } from "../../features/navigation/controller";
import type { RelayData } from "../../features/relay/service";
import { ChartBarIcon } from "../../shared/design-system/icons";
import { DEFAULT_DAYS } from "./stats";
import { ThreadBudget } from "./ThreadBudget";
import { TodaySpend } from "./TodaySpend";
import { todayStore } from "./today";
import { UsagePage } from "./UsagePage";

export const inject = [
  "settingsCards",
  "agents",
  "navigation",
  "relay",
  "conversation",
];
export const apply: PluginModule["apply"] = (ctx) => {
  const { agents, navigation, relay } = ctx;
  ctx.settingsCards.register({
    id: "usage",
    title: "Usage",
    icon: ChartBarIcon,
    group: "Plugins",
    component: () => (
      <UsageCard agents={agents} relay={relay} open={navigation.open} />
    ),
  });
  const today = todayStore(agents);
  ctx.effect(() => () => today.dispose());
  const openUsage = () =>
    void navigation.open({
      version: 1,
      kind: "settings",
      section: `${ctx.pluginOwner?.id ?? "buzz.usage"}/usage`,
    });
  // Every composer shows it beside Send, a thread's too: an inline thread
  // covers its channel's. All read one store, so two in view always agree.
  ctx.conversation.registerTool({
    id: "today",
    title: "Today’s agent spend",
    placement: "send",
    component: () => <TodaySpend store={today} openUsage={openUsage} />,
  });
  // The thread budget reads the last 30 days, so a thread that started
  // before today still counts in full. It reads only while turned on.
  const recent = todayStore(agents, Date.now, DEFAULT_DAYS);
  ctx.effect(() => () => recent.dispose());
  ctx.conversation.registerAccessory({
    id: "thread-budget",
    title: "Thread budget warning",
    component: ({ scope, channelId, threadRootId }) => (
      <ThreadBudget
        store={recent}
        openUsage={openUsage}
        scope={scope}
        channelId={channelId}
        threadRootId={threadRootId}
      />
    ),
  });
};

/** Each community's filters are its own: a switch shows that community's. */
function UsageCard({
  agents,
  relay,
  open,
}: {
  agents: Agents;
  relay: RelayData;
  open: Navigation["open"];
}) {
  const scope = useSyncExternalStore(
    relay.subscribe,
    () => relay.snapshot().scope,
    () => relay.snapshot().scope,
  );
  return (
    <UsagePage key={scope} viewScope={scope} agents={agents} open={open} />
  );
}
