import { Context } from "@deepseek-ai/cordis";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nip19 } from "nostr-tools";
import { hexToBytes } from "nostr-tools/utils";
import * as claudeCode from "../bundled/claude-code";
import * as codex from "../bundled/codex";
import * as goose from "../bundled/goose";
import { AgentsService } from "../features/agents/service";
import { provideBundledFileWrites } from "../features/host/service";
import { bundledOwner } from "../plugins/provenance";
import { connectAgent } from "./agent-connection";
import { agentSigner } from "./agent-signer";
import { AgentStore } from "./agent-store";
import { fileStorage } from "./file-storage";
import { fileStore } from "./file-store";
import { type HostedAgent, headlessNative } from "./native";
import { nodeFileWrites, nodeHost } from "./node-host";

/** How often each agent checks whether its relay archived it. */
const ARCHIVE_CHECK_MS = 60_000;

/** Runs every paired agent, each on its own relay connection, until SIGTERM. */
export async function run(root: string) {
  const relay = process.env.BUZZ_RELAY_URL;
  if (!relay) throw new Error("Set BUZZ_RELAY_URL to the community's relay");
  const store = new AgentStore(root);
  const grants = await store.list();
  if (!grants.length)
    throw new Error("No agents on this host: run `pair` first");
  let agents: HostedAgent[] = await Promise.all(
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
  // Presence takes a Web Lock per community, which Node may lack; this one
  // process is the only publisher for each agent.
  if (!navigator.locks)
    Object.defineProperty(navigator, "locks", {
      value: {
        request: (_name: string, _options: unknown, run: () => unknown) =>
          run(),
      },
    });
  globalThis.localStorage ??= fileStorage(join(root, "local-storage.json"));
  const host = nodeHost(root);
  provideBundledFileWrites(host, nodeFileWrites);
  ctx.provide("host", host);
  // No settings page or navigation here; the agents service brings its own
  // agent protection.
  ctx.provide("settingsCards", {
    has: () => false,
    register: () => () => {},
  });
  ctx.provide("navigation", { open: () => {}, dismiss: () => {} });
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
  for (const [id, harness] of [
    ["buzz.goose", goose],
    ["buzz.codex", codex],
    ["buzz.claude-code", claudeCode],
  ] as const)
    ctx
      .extend({ pluginOwner: bundledOwner({ id }) } as never)
      .plugin({ name: id, inject: harness.inject, apply: harness.apply });
  await new Promise((done) => setTimeout(done));
  const loaded = service.types().map((type) => type.key);
  console.log(`Harnesses: ${loaded.join(", ") || "none"}`);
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
      let stopped = false;
      const shutdown = async () => {
        if (stopped) return;
        stopped = true;
        clearInterval(watch);
        stop();
        await live.dispose();
      };
      // NIP-IA archival doesn't refuse the agent's connection on every
      // relay, so the agent stops itself once its relay archives it.
      const archives = live.session.archives;
      const check = async () => {
        await archives.refresh().catch(() => {});
        if (stopped || archives.state(agent.pubkey) !== "archived") return;
        console.log(
          `${agent.name} was removed from the community; stopping it`,
        );
        await store.retire(agent.pubkey);
        agents = agents.filter((item) => item.pubkey !== agent.pubkey);
        await shutdown();
        await service.refresh();
      };
      const watch = setInterval(() => void check(), ARCHIVE_CHECK_MS);
      if (archives.supported) void check();
      else clearInterval(watch);
      return shutdown;
    }),
  );
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  await Promise.all(stops.map((stop) => stop()));
}
