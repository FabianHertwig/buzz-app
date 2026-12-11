import { agentSigner } from "./agent-signer";
import type { AgentStore } from "./agent-store";
import type { PairedBatch } from "./pairing-payload";

/** How long one profile publish may take: all of a batch's run at once, well
 * inside the 30 seconds the app waits for `complete`. */
const PUBLISH_TIMEOUT_MS = 8_000;

/** Stores the batch, then publishes each agent's own `kind:0`, its name with
 * the owner's `auth` tag, to `origin` as the agent, so the app can add it to
 * its config channel once pairing succeeds. A refused or late publish removes
 * the whole batch again and rejects. */
export async function acceptBatch(
  batch: PairedBatch,
  store: AgentStore,
  origin: string,
  fetcher: typeof fetch = fetch,
) {
  await store.save(batch);
  try {
    await Promise.all(
      batch.agents.map(async (agent) => {
        const signer = agentSigner(agent.secret, agent.auth, fetcher);
        const profile = await signer.signEvent({
          kind: 0,
          content: JSON.stringify({ name: agent.name }),
          created_at: Math.floor(Date.now() / 1000),
          tags: [],
        });
        const response = await signer.request(
          `${origin}/events`,
          JSON.stringify(profile),
          AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
        );
        const reply = (await response.json().catch(() => ({}))) as {
          accepted?: boolean;
          message?: string;
        };
        if (!response.ok || !reply.accepted)
          throw new Error(
            `The community refused ${agent.name}'s profile: ${reply.message ?? response.status}`,
          );
      }),
    );
  } catch (error) {
    await Promise.all(batch.agents.map((agent) => store.remove(agent.pubkey)));
    throw error;
  }
}
