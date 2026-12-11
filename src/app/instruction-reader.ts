import { agentMemoryTarget, agentTarget } from "../bundled/agents/routes";
import type { InstructionReader } from "../features/agents/react";
import { communityDestination } from "../features/communities/destination";
import { ownerName } from "../plugins/owner";
import type { AppServices } from "./services";

/** What the composer's instructions control reads, from this device's agents
 * and plugins, and where its jumps go: only to screens that already exist. */
export function instructionReader(services: AppServices): InstructionReader {
  const { agents, plugins, navigation } = services;
  const scope = () => {
    const client = services.communities.snapshot();
    return client.viewer && client.selected
      ? {
          viewer: client.viewer,
          communityOrigin: communityDestination(client.selected).url,
        }
      : null;
  };
  const settings = (section: string, pluginId?: string) =>
    void navigation.open({
      version: 1,
      kind: "settings",
      section,
      ...(pluginId ? { pluginId } : {}),
      scope: scope(),
    });
  return {
    sources: (pubkey, place) => agents.instructionSources(pubkey, place),
    // Plugin instructions change with plugin activation, not agent state.
    subscribe(listener) {
      const stopAgents = agents.subscribe(listener);
      const stopPlugins = plugins.subscribe(listener);
      return () => {
        stopAgents();
        stopPlugins();
      };
    },
    pluginName: (id) => ownerName(plugins.snapshot(), id),
    open(jump) {
      switch (jump.kind) {
        case "agent":
          return void navigation.open(agentTarget(jump.pubkey));
        case "memory":
          return void navigation.open(agentMemoryTarget(jump.pubkey));
        case "team":
          return void navigation.open({
            version: 1,
            kind: "page",
            pluginId: "buzz.agents",
            pageId: "agents",
            route: {
              version: 1,
              params: jump.id ? { team: jump.id } : { tab: "teams" },
            },
          });
        case "plugin":
          return settings("plugins", jump.id);
        case "base":
          return settings("agents");
      }
    },
  };
}
