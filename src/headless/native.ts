import { join } from "node:path";
import type { BuzzClient } from "../buzz-mcp/client";
import { nodeClient } from "../buzz-mcp/node";
import type { AgentReads } from "../features/agents/reads";
import type {
  AgentIdentity,
  AgentsNative,
  Membership,
} from "../features/agents/native";
import type { RelayEvent } from "../features/relay/events";
import type { AgentGrant } from "./agent-store";

/** A paired agent as the host runs it: its grant, key and community. */
export type HostedAgent = AgentGrant & Readonly<{ key: string; relay: string }>;

const unavailable = (what: string) => () =>
  Promise.reject(new Error(`${what} isn't available on a headless host`));

/** `AgentsNative` for a headless host: the agents are the ones `pair` saved,
 * and each acts in its community through its own key, as `buzz-mcp` does.
 * Creating, porting and moving agents happen on the owner's desktop. */
export function headlessNative(
  agents: () => readonly HostedAgent[],
  root: string,
): AgentsNative & {
  /** The agent's memory, read and decrypted as the agent itself. */
  memoryListing(pubkey: string): AgentReads["memoryListing"];
} {
  const clients = new Map<string, BuzzClient>();
  const client = ({ pubkey }: Membership) => {
    const agent = agents().find((item) => item.pubkey === pubkey);
    if (!agent) throw new Error("No such agent on this host");
    let found = clients.get(pubkey);
    if (!found) {
      found = nodeClient({
        relay: agent.relay,
        key: agent.key,
        auth: JSON.stringify(agent.auth),
        root: join(root, "agents", pubkey, "work"),
        media: join(root, "agents", pubkey, "media"),
      });
      clients.set(pubkey, found);
    }
    return found;
  };
  const events = (list: readonly unknown[]) => list as RelayEvent[];
  return {
    memoryListing: (pubkey) => (_signal, slug, strong) =>
      client({ pubkey } as Membership).memories(slug, strong),
    list: async () =>
      agents().map(
        (agent): AgentIdentity => ({
          pubkey: agent.pubkey,
          relay: agent.relay,
          owner: agent.auth[1] ?? "",
          type: agent.tool,
          name: agent.name,
          deleted: false,
        }),
      ),
    create: unavailable("Creating agents"),
    portable: async () => ({ agents: [], teams: [], warnings: [] }),
    port: unavailable("Porting agents"),
    rename: unavailable("Renaming agents"),
    setPicture: unavailable("Pictures"),
    setType: unavailable("Changing an agent's tool"),
    join: unavailable("Joining another community"),
    beginLeave: unavailable("Leaving a community"),
    beginDelete: unavailable("Deleting agents"),
    holdRemoval: async () => {},
    releaseRemoval: async () => {},
    remove: unavailable("Removing agents here"),
    forget: async () => {},
    publish: async (member, event, options) =>
      (await client(member).publish(
        { kind: event.kind, content: event.content, tags: event.tags ?? [] },
        options,
      )) as RelayEvent,
    query: async (member, filters) =>
      events(await client(member).query(filters as never)),
    effectiveEdit: async (member, id, channel) => {
      const edit = await client(member).effectiveEdit?.(id, channel);
      if (!edit) throw new Error("Edits aren't readable here");
      return edit as RelayEvent;
    },
    searchProfiles: async (member, query, limit) => {
      const found = await client(member).searchProfiles?.(query, limit);
      return found && events(found);
    },
    upload: (member, data, mime) =>
      client(member).upload(Buffer.from(data, "base64"), mime),
    media: (member, url) => client(member).media(url),
    gitAuth: async (member, owner, repo) => {
      const auth = await client(member).gitAuth?.(owner, repo);
      if (!auth) throw new Error("Git isn't available here");
      return auth;
    },
    remember: async () => {
      throw new Error("Memory writes go through the agent's Buzz tools here");
    },
    publishProfile: async () => {},
    claim: async () => true,
    release: async () => {},
    keepAwake: async () => {},
  };
}
