import { isBundledContribution } from "../../plugins/provenance";
import type {
  ConversationExtensions,
  MinimizationPolicy,
} from "../conversation/contracts";
import type { Agent, Agents } from "./types";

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
  agents: Pick<Agents, "subscribe" | "find" | "snapshot">,
): MinimizationPolicy {
  // Timers, activity and other agent updates don't affect the timeline.
  const preferences = (list: readonly Agent[]) =>
    new Map(
      list.map(({ pubkey, owner, sharedChannels }) => [
        pubkey,
        {
          owner,
          minimize: !!sharedChannels?.minimizeMentions,
          expand: !!sharedChannels?.keepExpandedForOwner,
        },
      ]),
    );
  return {
    id,
    subscribe(listener) {
      let previous = preferences(agents.snapshot().agents);
      return agents.subscribe(() => {
        const next = agents.snapshot().agents;
        if (
          previous.size === next.length &&
          next.every(({ pubkey, owner, sharedChannels }) => {
            const old = previous.get(pubkey);
            return (
              old?.owner === owner &&
              old.minimize === !!sharedChannels?.minimizeMentions &&
              old.expand === !!sharedChannels?.keepExpandedForOwner
            );
          })
        )
          return;
        previous = preferences(next);
        listener();
      });
    },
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
