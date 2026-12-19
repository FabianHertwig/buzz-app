import { isBundledContribution } from "../../plugins/provenance";
import type {
  ConversationExtensions,
  MinimizationPolicy,
} from "../conversation/contracts";
import type { Agents } from "./types";

const id = "shared-channel-mentions";

/** The agent service outlives the Agents plugin. Suspend the send preference
 * whenever the matching timeline policy is absent, keeping both settings. */
export function mentionPolicyActive(
  policies: ConversationExtensions["minimizationPolicies"],
) {
  return policies
    ?.snapshot()
    .some(
      (entry) =>
        entry.key === `buzz.agents/${id}` && isBundledContribution(entry),
    );
}

export function mentionPolicy(
  agents: Pick<Agents, "subscribe" | "find">,
): MinimizationPolicy {
  return {
    id,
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
