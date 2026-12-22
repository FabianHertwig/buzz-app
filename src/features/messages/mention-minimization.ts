import type { Agents } from "../agents/types";
import { knownAgentPubkeys } from "../agents/known";
import { mentionPolicyActive } from "../agents/mention-policy";
import type { ConversationExtensions } from "../conversation/contracts";
import { isHuddleRoom } from "../huddle/lifecycle";
import { soloHasPeople } from "../solo/people";
import type { ComposerSession } from "./composer-session";
import { mentionChannel } from "./mention-admission";

/** Check only final notification recipients, after references are removed.
 * Recheck membership and the owner's switches after any profile read. */
export function minimizeMention(
  session: ComposerSession,
  channelId: string,
  recipients: readonly string[],
  agents: Agents,
  policies: ConversationExtensions["minimizationPolicies"],
  signal: AbortSignal,
): boolean | Promise<boolean> {
  const { viewer } = session;
  const eligible = () => {
    const channel = mentionChannel(session, channelId);
    if (
      !viewer ||
      !mentionPolicyActive(policies) ||
      (channel?.channelType !== "stream" && channel?.channelType !== "forum") ||
      channel.huddle ||
      isHuddleRoom(channel.description) ||
      !recipients.some((key) => {
        const agent = agents.find(key);
        return (
          agent?.owner === viewer && agent.sharedChannels?.minimizeMentions
        );
      })
    )
      return;
    const profiles = session.profiles.snapshot();
    const known = knownAgentPubkeys(profiles, session.agentChoices.snapshot());
    return { members: channel.members, profiles, known };
  };
  const initial = eligible();
  if (!initial?.members) return false;
  const { members, profiles, known } = initial;
  if (soloHasPeople(members, viewer, profiles, known)) return true;

  // On a cold channel read a small batch at a time. Stop at the first
  // confirmed person, even in a roster with thousands of members.
  const unnamed = session.profiles.unnamed?.();
  const missing = members.filter(
    (key) =>
      key !== viewer &&
      !known.has(key) &&
      !profiles.has(key) &&
      !unnamed?.has(key),
  );
  if (!missing.length) return false;
  return findPerson();
  async function findPerson() {
    // One budget for the entire roster. The directory shares reads with
    // other consumers, so stop waiting without cancelling their work.
    signal.throwIfAborted();
    let stop!: () => void;
    const stopped = new Promise<false>((resolve) => {
      stop = () => resolve(false);
    });
    const timer = setTimeout(stop, 1500);
    signal.addEventListener("abort", stop);
    try {
      const batch = 32;
      for (let i = 0; i < missing.length; i += batch) {
        // Other profile reads may have settled during the previous batch.
        const unnamedNow = session.profiles.unnamed?.();
        const keys = missing
          .slice(i, i + batch)
          .filter((key) => !unnamedNow?.has(key));
        if (!keys.length) continue;
        try {
          const read = session.profiles.ensure(keys);
          if ((await Promise.race([read, stopped])) === false) break;
        } catch {
          break;
        }
        signal.throwIfAborted();
        const current = eligible();
        if (!current) return false;
        if (
          soloHasPeople(
            current.members,
            viewer,
            current.profiles,
            current.known,
          )
        )
          return true;
      }
      signal.throwIfAborted();
      return false;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
}
