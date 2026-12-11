// @vitest-environment node
import { expect, it, vi } from "vitest";
import { AgentConfigStore } from "../features/agents/agent-config";
import { readConfig } from "./config-reader";

const OWNER = "a".repeat(64);
const AGENT = "b".repeat(64);

/** A session with no config channels whose reads answer `events`. */
function session(
  events: readonly {
    kind: number;
    pubkey: string;
    content: string;
    created_at: number;
    tags: string[][];
  }[],
) {
  return {
    relayAuthor: "c".repeat(64),
    snapshotRead: async (filters: readonly { kinds?: number[] }[]) =>
      events.filter((event) => filters[0]?.kinds?.includes(event.kind)),
    channels: { findLabeled: async () => [] },
    live: {
      snapshot: () => ({ status: "connected" }),
      subscribe: () => () => {},
    },
    artifacts: {
      sync: () => {
        throw new Error("no sync");
      },
    },
  } as never;
}

async function mirrored(listingBy: string) {
  const publishProfile = vi.fn(async () => undefined);
  const reader = readConfig({
    session: session([
      {
        kind: 30177,
        pubkey: listingBy,
        content: JSON.stringify({
          name: "Renamed",
          picture: "https://x/p.png",
        }),
        created_at: 5,
        tags: [["d", AGENT]],
      },
      {
        kind: 0,
        pubkey: AGENT,
        content: JSON.stringify({ name: "Old", about: "kept" }),
        created_at: 9,
        tags: [],
      },
    ]),
    agent: AGENT,
    owner: OWNER,
    community: "wss://relay.test",
    store: new AgentConfigStore(new Map() as never),
    teams: () => {},
    changed: () => {},
    publishProfile,
  });
  await new Promise((done) => setTimeout(done, 20));
  reader.stop();
  return publishProfile.mock.calls;
}

it("test_owner_listing_renames_the_agent_profile", async () => {
  expect(await mirrored(OWNER)).toEqual([
    [{ name: "Renamed", about: "kept", picture: "https://x/p.png" }, 9],
  ]);
});

it("test_listing_not_signed_by_the_owner_is_ignored", async () => {
  expect(await mirrored("d".repeat(64))).toEqual([]);
});
