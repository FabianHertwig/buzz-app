import { Context } from "@deepseek-ai/cordis";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nip19 } from "nostr-tools";
import { hexToBytes } from "nostr-tools/utils";
import { AgentsService } from "../features/agents/service";
import { connectAgent } from "./agent-connection";
import { agentSigner } from "./agent-signer";
import { AgentStore } from "./agent-store";
import { fileStore } from "./file-store";
import { type HostedAgent, headlessNative } from "./native";

/** Runs every paired agent, each on its own relay connection, until SIGTERM. */
export async function run(root: string) {
  const relay = process.env.BUZZ_RELAY_URL;
  if (!relay) throw new Error("Set BUZZ_RELAY_URL to the community's relay");
  const grants = await new AgentStore(root).list();
  if (!grants.length)
    throw new Error("No agents on this host: run `pair` first");
  const agents: HostedAgent[] = await Promise.all(
    grants.map(async (grant) => ({
      ...grant,
      key: (
        await readFile(join(root, "agents", grant.pubkey, "key"), "utf8")
      ).trim(),
      relay,
    })),
  );
  const owner = agents[0]?.auth[1] ?? "";
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    promptSections: () => undefined,
    on: () => true,
    subscribe: () => () => {},
    settled: () => true,
  });
  const native = headlessNative(() => agents, root);
  const service = new AgentsService(
    ctx,
    // No owner session here: each agent connects as itself below.
    {
      snapshot: () => ({ viewer: owner, selected: undefined }) as never,
      subscribe: () => () => {},
      open: () => undefined,
    },
    native,
    fileStore(join(root, "state.json")),
    () => Promise.reject(new Error("Agents are paired from the Buzz app")),
  );
  await service.refresh();
  const stops = await Promise.all(
    agents.map(async (agent) => {
      const secret = agent.key.startsWith("nsec1")
        ? (nip19.decode(agent.key as `nsec1${string}`).data as Uint8Array)
        : hexToBytes(agent.key);
      const live = await connectAgent(agentSigner(secret, agent.auth), relay);
      console.log(`${agent.name} (${agent.tool}) is connected`);
      const stop = service.connectAgent(
        { key: agent.pubkey, owner, pubkey: agent.pubkey },
        { ...live, memoryListing: native.memoryListing(agent.pubkey) },
      );
      return () => {
        stop();
        live.dispose();
      };
    }),
  );
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  for (const stop of stops) stop();
}
