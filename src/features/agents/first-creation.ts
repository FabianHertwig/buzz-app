import { relayOrigin } from "../communities/destination";
import { relayPartition } from "../relay/partition";
import type { RelayData, RelaySnapshot } from "../relay/service";
import { replaceView } from "../../shared/view-state";
import type { Agent, Agents, NewAgent } from "./service";

// Stable versions read this device-local receipt from the same partition.
export const firstAgentReceipt = (agent: string) =>
  `bestie-first-agent.v1:${agent}`;

export function rememberFirstAgent(
  scope: string,
  agent: Pick<Agent, "owner" | "relay" | "pubkey">,
) {
  if (scope === relayPartition(relayOrigin(agent.relay), agent.owner))
    replaceView(scope, firstAgentReceipt(agent.pubkey), null, {
      channel: null,
    });
}

async function firstCreation(agents: Agents, connection: RelaySnapshot) {
  const { origin, viewer, scope, session } = connection;
  const local = agents.snapshot();
  if (
    connection.status !== "ready" ||
    !origin ||
    !viewer ||
    scope !== relayPartition(origin, viewer) ||
    local.agents.length
  )
    return false;

  const source = session.agentChoices;
  const before = source.snapshot();
  if (before.identities.length) return false;
  // Reuse settled evidence. If the form opened at startup, finish the finite
  // reads before creation can add its own identity to the inventory.
  try {
    await Promise.all([
      local.status === "loading" || before.pending || !before.complete
        ? source.refresh()
        : undefined,
      ["idle", "loading"].includes(before.archives.status)
        ? session.archives.ensure()
        : undefined,
    ]);
  } catch {
    // Missing provenance omits local decoration without losing the creation.
    return false;
  }
  const choices = source.snapshot();
  const inventory = agents.snapshot();
  return (
    inventory.status === "ready" &&
    !inventory.agents.length &&
    choices.complete &&
    !choices.pending &&
    !choices.error &&
    !choices.identities.length &&
    !choices.archives.error &&
    ["ready", "unavailable"].includes(choices.archives.status)
  );
}

/** Both ordinary creation forms use the account and inventory at submission. */
export async function createWithFirstAgentWelcome(
  agents: Agents,
  relay: RelayData,
  connection: RelaySnapshot,
  input: NewAgent,
) {
  const { origin, scope, session } = connection;
  const first = await firstCreation(agents, connection);
  // A provider may finish after switching accounts. Bind the write and
  // receipt to the destination selected at submission.
  const live = relay.snapshot();
  if (live.session !== session || live.scope !== scope)
    throw new Error(
      "The account or community changed. Try creating the agent again.",
    );
  const agent = await agents.create({
    ...input,
    ...(connection.status === "ready" && origin ? { community: origin } : {}),
  });
  if (first && scope) rememberFirstAgent(scope, agent);
  return agent;
}
