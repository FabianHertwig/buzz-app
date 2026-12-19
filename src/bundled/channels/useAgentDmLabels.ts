import { useMemo, useSyncExternalStore } from "react";
import type { Agents } from "../../features/agents/service";
import { useAgentsSnapshot } from "../../features/agents/react";
import { visibleTeams } from "../../features/agents/visible-teams";
import type { RelaySession } from "../../features/relay/session";
import type { AgentDmLabels } from "./useChannelLabels";

/** What `useChannelLabels` needs to mark agent DMs and name team DMs, shared
 * by the nav and the conversation page so both agree on which DMs are
 * agent-only. */
export function useAgentDmLabels(
  session: RelaySession,
  agents: Agents | undefined,
  viewer: string | undefined,
) {
  const library = useSyncExternalStore(
    session.agentChoices.subscribe,
    session.agentChoices.snapshot,
    session.agentChoices.snapshot,
  );
  const snapshot = useAgentsSnapshot(agents);
  const teams = useMemo(
    () => (agents && snapshot ? visibleTeams(agents) : []),
    [agents, snapshot],
  );
  const labels = useMemo<AgentDmLabels | undefined>(
    () => (viewer ? { viewer, library, teams } : undefined),
    [viewer, library, teams],
  );
  return { teams, labels };
}
