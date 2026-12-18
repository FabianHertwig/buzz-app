import { invoke } from "@tauri-apps/api/core";
import { activityApiSupported, activityFailure } from "../relay/activity-api";
import { admitSignedRequest } from "../relay/transport";
import { communityDestination } from "./destination";

/** NIP-11 `supported_extensions` name of `GET /buzz/v1/community/agents`, an
 * addition to `buzz_v1` version 2 (block/buzz `docs/community-agent-directory.md`). */
export const COMMUNITY_AGENTS_EXTENSION = "buzz-v1-community-agents";

/** Whether the relay's discovery document advertises the agent directory. */
export function communityAgentsSupported(info: Record<string, unknown>) {
  return (
    activityApiSupported(info) &&
    Array.isArray(info.supported_extensions) &&
    info.supported_extensions.includes(COMMUNITY_AGENTS_EXTENSION)
  );
}

export type CommunityAgent = {
  pubkey: string;
  owner_pubkey: string;
  display_name: string | null;
};

export type CommunityAgentPage = {
  agents: CommunityAgent[];
  next_cursor: string | null;
};

export type CommunityAgentResult =
  | { kind: "ready"; page: CommunityAgentPage }
  | { kind: "unavailable" | "denied" };

const publicKey = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function agent(value: unknown): value is CommunityAgent {
  return (
    !!value &&
    typeof value === "object" &&
    "pubkey" in value &&
    publicKey(value.pubkey) &&
    "owner_pubkey" in value &&
    publicKey(value.owner_pubkey) &&
    "display_name" in value &&
    (value.display_name === null || typeof value.display_name === "string")
  );
}

function page(value: unknown, after?: string): CommunityAgentPage {
  if (
    value &&
    typeof value === "object" &&
    "agents" in value &&
    Array.isArray(value.agents) &&
    value.agents.length <= 50 &&
    value.agents.every(agent) &&
    value.agents.every(
      (row, index, rows) =>
        row.pubkey > (rows[index - 1]?.pubkey ?? after ?? ""),
    ) &&
    "next_cursor" in value &&
    (value.next_cursor === null ||
      (publicKey(value.next_cursor) &&
        value.next_cursor === value.agents.at(-1)?.pubkey))
  )
    return {
      agents: value.agents,
      next_cursor: value.next_cursor,
    };
  throw new Error("Invalid community agent directory response");
}

/** The signed page is read by the desktop host for this community and viewer. */
export async function readCommunityAgents(
  community: string,
  viewer: string,
  signal: AbortSignal,
  after?: string,
): Promise<CommunityAgentResult> {
  signal.throwIfAborted();
  const origin = communityDestination(community).url;
  const response = await admitSignedRequest(
    origin,
    viewer,
    async () => {
      signal.throwIfAborted();
      const result = await invoke<{
        status: number;
        headers: Record<string, string>;
        body: string;
      } | null>("relay_community_agents", {
        community: origin,
        viewer,
        after: after ?? null,
      });
      if (!result) return new Response(null, { status: 404 });
      return new Response(result.body, {
        status: result.status,
        headers: result.headers,
      });
    },
    signal,
    activityFailure,
    "read",
  );
  signal.throwIfAborted();
  if (response.status === 404) return { kind: "unavailable" };
  if (response.status === 401 || response.status === 403)
    return { kind: "denied" };
  if (response.status !== 200)
    throw new Error("The community agent directory could not be read");
  return { kind: "ready", page: page(await response.json(), after) };
}
