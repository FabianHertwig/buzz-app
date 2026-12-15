import { Context } from "@deepseek-ai/cordis";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nip19 } from "nostr-tools";
import { hexToBytes } from "nostr-tools/utils";
import * as claudeCode from "../bundled/claude-code";
import * as codex from "../bundled/codex";
import * as goose from "../bundled/goose";
import type { AgentBinding } from "../features/agents/community-config";
import {
  AgentsService,
  connectAgent as runAsItself,
} from "../features/agents/service";
import { registerDecideTool } from "../features/decisions/agent-tool";
import type { SyncedTeam } from "../features/agents/team-config";
import { provideBundledFileWrites } from "../features/host/service";
import { bundledOwner } from "../plugins/provenance";
import { connectAgent, relayInfo } from "./agent-connection";
import { agentSigner } from "./agent-signer";
import { watchArchive } from "./archive-watch";
import { readConfig } from "./config-reader";
import { AgentStore, StoreLocked } from "./agent-store";
import { attentionOnRelay } from "./attention-storage";
import { hostDecisions } from "./decisions";
import { fileStorage } from "./file-storage";
import { fileStore } from "./file-store";
import { type HostedAgent, headlessNative } from "./native";
import { nodeFileWrites, nodeHost } from "./node-host";
import { postEvent } from "./profiles";

/** How long an agent waits for its first config discovery before it starts. */
const FIRST_CONFIG_MS = 30_000;
/** How many agents connect at once when the host starts. */
const STARTING = 4;

/** Runs every paired agent, each on its own relay connection, until SIGTERM. */
export async function run(root: string) {
  const relay = process.env.BUZZ_RELAY_URL;
  if (!relay) throw new Error("Set BUZZ_RELAY_URL to the community's relay");
  const store = new AgentStore(root);
  // Waits out a pair or remove, so it never reads a batch half moved in.
  let release: (() => Promise<void>) | undefined;
  while (!release) {
    release = await store.lock().catch((error: unknown) => {
      if (error instanceof StoreLocked) return undefined;
      throw error;
    });
    if (!release) await new Promise((done) => setTimeout(done, 1000));
  }
  const grants = await store
    .recover()
    .then(() => store.list())
    .finally(release);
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
  const decisions = hostDecisions(ctx, relay);
  console.log(
    decisions
      ? "Decisions: Jev with BUZZ_TYPESAFE_API_KEY"
      : "Decisions: off; message watch classifiers let matching messages through",
  );
  const state = fileStore(join(root, "state.json"));
  const { supported: onRelay, kept } = await attentionOnRelay(
    state,
    agents.map((agent) => agent.pubkey),
    await relayInfo(relay),
  );
  for (const pubkey of kept)
    console.log(
      `${agents.find((agent) => agent.pubkey === pubkey)?.name}'s attention stays on this host: it has watches here, which its owner moves to the relay`,
    );
  if (!onRelay)
    console.log(
      "This relay doesn't support attention on the relay; agents keep theirs on this host, and attention already on the relay doesn't run",
    );
  /** Each agent's config reader binding, by pubkey. */
  const bindings = new Map<string, () => AgentBinding>();
  const service = new AgentsService(
    ctx,
    // No owner session here: each agent connects as itself below.
    {
      snapshot: () => ({ viewer: owner, selected: undefined }) as never,
      subscribe: () => () => {},
      open: () => undefined,
    },
    native,
    state,
    () => Promise.reject(new Error("Agents are paired from the Buzz app")),
    undefined,
    decisions,
    (agent) => bindings.get(agent.pubkey)?.() ?? {},
  );
  const config = service.headlessConfig();
  /** The teams each agent found; the owner's teams are all of them. */
  const found = new Map<string, readonly SyncedTeam[]>();
  const teamsFound = (community: string) => {
    const teams = new Map<string, SyncedTeam>();
    for (const team of [...found.values()].flat()) {
      const had = teams.get(team.id);
      teams.set(
        team.id,
        had
          ? {
              ...team,
              members: [...new Set([...had.members, ...team.members])],
            }
          : team,
      );
    }
    config.setTeams(owner, community, [...teams.values()]);
  };
  await service.refresh();
  // Attention runs only while a plugin controls it, as the Attention plugin
  // does on the desktop: watches, timers and their tools for every harness.
  ctx
    .extend({ pluginOwner: bundledOwner({ id: "buzz.watching" }) } as never)
    .plugin({
      name: "buzz.watching",
      inject: ["agents"],
      apply: (scope: Context) => scope.agents.controlAttention(),
    });
  if (decisions)
    ctx
      .extend({ pluginOwner: bundledOwner({ id: "buzz.agents" }) } as never)
      .plugin({
        name: "buzz.decisions-tool",
        inject: ["agents", "decisions"],
        apply: (scope: Context) =>
          registerDecideTool(scope.agents, scope.decisions),
      });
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
  const start = async (agent: HostedAgent) => {
    const secret = agent.key.startsWith("nsec1")
      ? (nip19.decode(agent.key as `nsec1${string}`).data as Uint8Array)
      : hexToBytes(agent.key);
    const signer = agentSigner(secret, agent.auth);
    const live = await connectAgent(signer, relay);
    const community = config.home({ pubkey: agent.pubkey, relay });
    /** Its name as its profile now gives it. */
    let name = agent.name;
    const reader = readConfig({
      session: live.session,
      agent: agent.pubkey,
      owner,
      community,
      store: config.store,
      teams: (teams) => {
        found.set(agent.pubkey, teams);
        teamsFound(community);
      },
      changed: () => void service.refresh(),
      publishProfile: async (content, after) => {
        await postEvent(signer, live.origin, {
          kind: 0,
          content: JSON.stringify(content),
          created_at: Math.max(Math.floor(Date.now() / 1000), after + 1),
          tags: [],
        });
      },
      // The listing's name, even when the profile already has it: after a
      // restart the stored one is the name it was paired with.
      named: (next) => {
        if (next === name) return;
        name = next;
        // What the service lists, as team rosters, follows it too.
        agents = agents.map((item) =>
          item.pubkey === agent.pubkey ? { ...item, name } : item,
        );
        void service.refresh();
      },
    });
    bindings.set(agent.pubkey, reader.binding);
    // Its first mention waits for its synced config, but a relay slow to
    // answer doesn't keep it offline.
    await Promise.race([
      reader.ready,
      new Promise((done) => setTimeout(done, FIRST_CONFIG_MS)),
    ]);
    console.log(`${name} (${agent.tool}) is connected`);
    const stop = runAsItself(
      service,
      { key: agent.pubkey, owner, pubkey: agent.pubkey },
      {
        ...live,
        memoryListing: native.memoryListing(agent.pubkey),
        attentionSupported: onRelay,
      },
    );
    let stopped: Promise<void> | undefined;
    const shutdown = () => {
      stopped ??= (async () => {
        stopWatch();
        reader.stop();
        bindings.delete(agent.pubkey);
        stop();
        await live.dispose();
      })();
      return stopped;
    };
    const stopWatch = watchArchive(
      live.session.archives,
      agent.pubkey,
      async () => {
        console.log(`${name} was removed from the community; stopping it`);
        await store.retire(agent.pubkey);
        found.delete(agent.pubkey);
        teamsFound(community);
        agents = agents.filter((item) => item.pubkey !== agent.pubkey);
        await shutdown();
        await service.refresh();
      },
    );
    return shutdown;
  };
  // A few agents connect at a time, and one that can't doesn't stop the others.
  const stops: (() => Promise<void>)[] = [];
  const queue = [...agents];
  const starter = async () => {
    for (let agent = queue.shift(); agent; agent = queue.shift()) {
      const { name } = agent;
      await start(agent).then(
        (stop) => void stops.push(stop),
        (error) => console.error(`${name} could not connect: ${String(error)}`),
      );
    }
  };
  await Promise.all(Array.from({ length: STARTING }, starter));
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  await Promise.all(stops.map((stop) => stop()));
  await ctx.fiber.dispose();
}
