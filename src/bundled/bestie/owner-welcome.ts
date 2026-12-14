import { useEffect } from "react";
import type { RemoteAgentType } from "../../features/agents/service";
import type { RelaySession } from "../../features/relay/session";
import { adoption } from "../../features/agents/adopt-existing-agent";
import { followProviderName } from "../../features/agents/provider-name";
import { wssOrigin } from "../../features/communities/destination";
import { savedAgentStore } from "../../features/solo/default-agent";
import { bestieChat, rememberWelcomedChat, welcomedChat } from "./chat";
import { forgetFirstAgent, rememberFirstAgent } from "./FirstAgentWelcome";

export type OwnerWelcome = NonNullable<RemoteAgentType["welcome"]>;

/** How long a provider's welcome call may take before it is given up on. */
export const WELCOME_TIMEOUT_MS = 10_000;

const REFRESH_ATTEMPTS = 3;
const REFRESH_DELAY_MS = 1_000;
const attempted = new Set<string>();

/** Whether `agent` is selectable after a fresh read of the account's agents,
 * reading again a few times after a short delay: an agent another device just
 * made may take a moment to appear. */
export async function selectableAfterRefresh(
  session: RelaySession,
  agent: string,
) {
  for (let attempt = 1; ; attempt++) {
    await session.agentChoices.refresh(true, { fresh: true });
    if (
      session.agentChoices
        .snapshot()
        .selectable.some((choice) => choice.pubkey === agent)
    )
      return true;
    if (attempt === REFRESH_ATTEMPTS) return false;
    await new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS));
  }
}

/** Holds the saved Bestie, `agent` or else the current one: the check says
 * whether it is still that one with no choice or removal made here since, so
 * an automatic choice may replace it. */
export function holdBestie(
  session: RelaySession,
  scope: string,
  agent = savedAgentStore(session, scope).snapshot(),
) {
  const bestie = savedAgentStore(session, scope);
  const revision = bestie.revision();
  return () =>
    bestie.snapshot() === agent &&
    bestie.revision() === revision &&
    !bestie.saving();
}

/** Once the first hosted agent's verified DM `channel` is open, asks its
 * provider to greet the owner there, whichever DM Bestie shows meanwhile, until
 * this device has converged (the greeted DM saved, which later visits then
 * leave alone). The claim names this agent in a DM verified here, which Bestie
 * then shows, or names another agent, as when the provider names the owner's
 * first agent from another device. The saved Bestie is never replaced here:
 * nothing saved to the account proves the owner chose no other Bestie, so the
 * other agent only gets its own greeting for when the owner chooses it. A
 * failure, or a claimed agent or DM not yet available, is retried on a later
 * visit. */
export function useOwnerWelcome({
  session,
  scope,
  community,
  agent,
  channel,
  welcome,
}: {
  session: RelaySession;
  scope: string;
  community: string | undefined;
  agent: string;
  /** The verified DM of a first agent; undefined while there is none. */
  channel: string | undefined;
  welcome: OwnerWelcome | undefined;
}) {
  useEffect(() => {
    if (!welcome || !channel || !community) return;
    const id = JSON.stringify([scope, agent, channel]);
    if (attempted.has(id) || welcomedChat(scope, agent) !== undefined) return;
    attempted.add(id);
    // A greeting can arrive even when its answer is lost, and rename it.
    followProviderName(scope, agent);
    void (async () => {
      const { claimed, claimedChat, unclaimed } = await welcome
        .enqueue({
          pubkey: agent,
          community: wssOrigin(community),
          channel,
          signal: AbortSignal.timeout(WELCOME_TIMEOUT_MS),
        })
        .then(
          (claim) => ({
            claimed: claim.agent,
            claimedChat: claim.solo ?? claim.channel,
            unclaimed: false,
          }),
          (reason: unknown) => {
            const adopted = adoption(reason);
            if (!adopted) throw reason;
            return {
              claimed: adopted.pubkey,
              claimedChat: undefined,
              unclaimed: true,
            };
          },
        );
      // Done once this device converged on the claimed DM or first agent.
      // Otherwise a later visit asks again: the provider keeps one claim, so
      // repeating is safe.
      if (claimed === agent) {
        const greeted = claimedChat ?? channel;
        if (
          greeted !== channel &&
          bestieChat(
            session.channels.list().channels,
            session.viewer,
            agent,
            greeted,
            true,
          )?.id !== greeted
        )
          throw new Error("The greeted DM isn't available here yet.");
        if (!rememberWelcomedChat(scope, agent, greeted))
          throw new Error("The greeted DM couldn't be saved.");
        return;
      }
      followProviderName(scope, claimed);
      if (!(await selectableAfterRefresh(session, claimed)))
        throw new Error("The claimed agent isn't available yet.");
      // Not greeted yet, so its own DM asks for the greeting.
      if (unclaimed && !rememberFirstAgent(scope, claimed))
        throw new Error("The claimed agent's greeting couldn't be saved.");
      if (claimedChat && !rememberWelcomedChat(scope, claimed, claimedChat))
        throw new Error("The greeted DM couldn't be saved.");
      forgetFirstAgent(scope, agent);
    })().catch(() => attempted.delete(id));
  }, [session, scope, community, agent, channel, welcome]);
}
