import { agentSigner } from "./agent-signer";
import type { Signer } from "../features/relay/transport";
import { type AgentStore, RollbackFailed } from "./agent-store";
import type { PairedBatch } from "./pairing-payload";

/** How long one profile publish may take: all of a batch's run at once, well
 * inside the 30 seconds the app waits for `complete`. */
const PUBLISH_TIMEOUT_MS = 8_000;

/** Signs `event` as the agent and posts it to `origin`; rejects unless the
 * relay accepts it. */
export async function postEvent(
  signer: Signer,
  origin: string,
  event: Parameters<Signer["signEvent"]>[0],
) {
  const signed = await signer.signEvent(event);
  const response = await signer.request(
    `${origin}/events`,
    JSON.stringify(signed),
    AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
  );
  const reply = (await response.json().catch(() => ({}))) as {
    accepted?: boolean;
    message?: string;
  };
  if (!response.ok || !reply.accepted)
    throw new Error(reply.message || `HTTP ${response.status}`);
  return signed;
}

/** Stores the batch, then publishes each agent's own `kind:0`, its name with
 * the owner's `auth` tag, to `origin` as the agent, so the app can add it to
 * its config channel once pairing succeeds. A refused or late publish removes
 * the whole batch again, after clearing the profiles already accepted, and
 * rejects. */
export async function acceptBatch(
  batch: PairedBatch,
  store: AgentStore,
  origin: string,
  fetcher: typeof fetch = fetch,
) {
  try {
    await store.save(batch);
    await publish(batch, store, origin, fetcher);
  } finally {
    // The keys are on disk now, or gone again: no copy stays in memory.
    for (const agent of batch.agents) agent.secret.fill(0);
  }
}

async function publish(
  batch: PairedBatch,
  store: AgentStore,
  origin: string,
  fetcher: typeof fetch,
) {
  const accepted: {
    signer: Signer;
    profile: { id: string; created_at: number };
  }[] = [];
  const post = (signer: Signer, event: Parameters<Signer["signEvent"]>[0]) =>
    postEvent(signer, origin, event);
  const results = await Promise.allSettled(
    batch.agents.map(async (agent) => {
      const signer = agentSigner(agent.secret, agent.auth, fetcher);
      const profile = await post(signer, {
        kind: 0,
        content: JSON.stringify({ name: agent.name }),
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
      }).catch((error: Error) => {
        throw new Error(
          `The community refused ${agent.name}'s profile: ${error.message}`,
        );
      });
      accepted.push({ signer, profile });
    }),
  );
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (!failed) return;
  // Best effort, while the keys are still here: an empty profile clears the
  // name people search shows, and a deletion removes it.
  await Promise.allSettled(
    accepted.map(async ({ signer, profile }) => {
      const empty = await post(signer, {
        kind: 0,
        content: "{}",
        created_at: profile.created_at + 1,
        tags: [],
      });
      await post(signer, {
        kind: 5,
        content: "",
        created_at: empty.created_at,
        tags: [
          ["e", empty.id],
          ["k", "0"],
        ],
      });
    }),
  );
  await Promise.all(
    batch.agents.map((agent) => store.remove(agent.pubkey)),
  ).catch(() => {
    throw new RollbackFailed("A failed publish couldn't delete its agents");
  });
  throw failed.reason;
}
