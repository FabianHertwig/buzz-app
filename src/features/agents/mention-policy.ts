import type { MinimizationPolicy } from "../conversation/contracts";
import type { Agents } from "./types";

export function mentionPolicy(
  agents: Pick<Agents, "subscribe" | "find">,
): MinimizationPolicy {
  return {
    id: "shared-channel-mentions",
    subscribe: (listener) => agents.subscribe(listener),
    keepExpanded: ({ layout, message, viewer }) =>
      layout === "timeline" &&
      !!message.threadTitle &&
      !!viewer &&
      message.authorId === viewer &&
      message.mentions.some((key) => {
        const agent = agents.find(key);
        return (
          agent?.owner === viewer &&
          !!agent.sharedChannels?.minimizeMentions &&
          agent.sharedChannels.keepExpandedForOwner
        );
      }),
  };
}
