// @vitest-environment node
import { expect, it, vi } from "vitest";
import { AgentConfigStore } from "../features/agents/agent-config";
import {
  LISTING_MS,
  ROSTER_SETTLE_MS,
  readConfig,
  type FollowOwn,
} from "./config-reader";

const OWNER = "a".repeat(64);
const AGENT = "b".repeat(64);

const findLabeled = vi.fn(async () => []);

/** A session with no config channels whose reads answer `events`. */
function session(
  events: {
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
    channels: { findLabeled },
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

it("test_a_rename_after_start_reaches_the_profile_without_a_restart", async () => {
  vi.useFakeTimers();
  const listing = {
    kind: 30177,
    pubkey: OWNER,
    content: JSON.stringify({ name: "First" }),
    created_at: 5,
    tags: [["d", AGENT]],
  };
  const publishProfile = vi.fn(
    async (_content: Record<string, unknown>, _after: number) => undefined,
  );
  const reader = readConfig({
    session: session([listing]),
    agent: AGENT,
    owner: OWNER,
    community: "wss://relay.test",
    store: new AgentConfigStore(new Map() as never),
    teams: () => {},
    changed: () => {},
    publishProfile,
  });
  await vi.advanceTimersByTimeAsync(10);
  listing.content = JSON.stringify({ name: "Second" });
  await vi.advanceTimersByTimeAsync(LISTING_MS);
  reader.stop();
  vi.useRealTimers();
  expect(publishProfile.mock.calls.map(([content]) => content.name)).toEqual([
    "First",
    "Second",
  ]);
});

it("test_a_roster_naming_the_agent_rediscovers_its_teams", async () => {
  vi.useFakeTimers();
  let sink: Parameters<FollowOwn>[1] | undefined;
  const followOwn: FollowOwn = (filters, given) => {
    expect(filters).toEqual([{ kinds: [39002], "#p": [AGENT], limit: 0 }]);
    sink = given;
    return () => {};
  };
  const reader = readConfig({
    session: session([]),
    agent: AGENT,
    owner: OWNER,
    community: "wss://relay.test",
    store: new AgentConfigStore(new Map() as never),
    followOwn,
    teams: () => {},
    changed: () => {},
    publishProfile: async () => undefined,
  });
  await vi.advanceTimersByTimeAsync(10);
  const before = findLabeled.mock.calls.length;
  expect(before).toBeGreaterThan(0);
  const roster = { kind: 39002, tags: [["p", AGENT]], content: "" };
  sink?.event({ ...roster, pubkey: "d".repeat(64) } as never);
  sink?.event({ ...roster, pubkey: "c".repeat(64) } as never);
  sink?.event({ ...roster, pubkey: "c".repeat(64) } as never);
  await vi.advanceTimersByTimeAsync(ROSTER_SETTLE_MS);
  reader.stop();
  vi.useRealTimers();
  // One discovery for the burst, and none for a roster the relay didn't sign.
  // The first discovery made `before` lookups; the burst makes as many again.
  expect(findLabeled.mock.calls.length).toBe(2 * before);
});
