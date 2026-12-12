// @vitest-environment node
import { expect, it, vi } from "vitest";
import { AgentConfigStore } from "../features/agents/agent-config";
import { SETTLE_MS, readConfig } from "./config-reader";

const OWNER = "a".repeat(64);
const AGENT = "b".repeat(64);

const findLabeled = vi.fn(async () => []);
/** What the session's live listener hears, as the relay would send it. */
let hear: (events: readonly unknown[]) => void = () => {};
/** What the session's membership listener hears. */
let hint: () => void = () => {};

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
    subscribeMembership: (listener: () => void) => {
      hint = listener;
      return () => {
        hint = () => {};
      };
    },
    subscribeLive: (
      listener: (batch: { events: readonly unknown[] }) => void,
    ) => {
      hear = (events) => listener({ events });
      return () => {
        hear = () => {};
      };
    },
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
    named: () => {},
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

function reading(
  events: Parameters<typeof session>[0],
  named: (name: string) => void = () => {},
) {
  const publishProfile = vi.fn(
    async (_content: Record<string, unknown>, _after: number) => undefined,
  );
  const reader = readConfig({
    session: session(events),
    agent: AGENT,
    owner: OWNER,
    community: "wss://relay.test",
    store: new AgentConfigStore(new Map() as never),
    teams: () => {},
    changed: () => {},
    named,
    publishProfile,
  });
  return { reader, publishProfile };
}

it("test_a_rename_heard_live_reaches_the_profile_without_a_restart", async () => {
  vi.useFakeTimers();
  const listing = {
    kind: 30177,
    pubkey: OWNER,
    content: JSON.stringify({ name: "First" }),
    created_at: 5,
    tags: [["d", AGENT]],
  };
  const { reader, publishProfile } = reading([listing]);
  await vi.advanceTimersByTimeAsync(10);
  listing.content = JSON.stringify({ name: "Second" });
  hear([listing]);
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  reader.stop();
  vi.useRealTimers();
  expect(publishProfile.mock.calls.map(([content]) => content.name)).toEqual([
    "First",
    "Second",
  ]);
});

it("test_the_agent_joining_a_channel_rediscovers_its_teams", async () => {
  vi.useFakeTimers();
  const { reader } = reading([]);
  await vi.advanceTimersByTimeAsync(10);
  const before = findLabeled.mock.calls.length;
  expect(before).toBeGreaterThan(0);
  // A burst of the session's membership hints: one discovery.
  hint();
  hint();
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  reader.stop();
  vi.useRealTimers();
  expect(findLabeled.mock.calls.length).toBe(2 * before);
});

it("test_the_listing_names_the_agent_even_when_its_profile_matches", async () => {
  const named = vi.fn();
  const { reader, publishProfile } = reading(
    [
      {
        kind: 30177,
        pubkey: OWNER,
        content: JSON.stringify({ name: "Renamed" }),
        created_at: 5,
        tags: [["d", AGENT]],
      },
      {
        kind: 0,
        pubkey: AGENT,
        content: JSON.stringify({ name: "Renamed" }),
        created_at: 9,
        tags: [],
      },
    ],
    named,
  );
  await new Promise((done) => setTimeout(done, 20));
  reader.stop();
  expect(named).toHaveBeenCalledWith("Renamed");
  expect(publishProfile).not.toHaveBeenCalled();
});

it("test_ready_waits_for_the_pass_after_one_the_session_cancels", async () => {
  findLabeled.mockClear();
  findLabeled.mockRejectedValueOnce(
    new DOMException("Relay read cancelled", "AbortError"),
  );
  const named = vi.fn();
  const { reader } = reading(
    [
      {
        kind: 30177,
        pubkey: OWNER,
        content: JSON.stringify({ name: "Listed" }),
        created_at: 5,
        tags: [["d", AGENT]],
      },
    ],
    named,
  );
  const first = findLabeled.mock.calls.length;
  await reader.ready;
  reader.stop();
  // Ready came from a second, uncancelled pass.
  expect(findLabeled.mock.calls.length).toBeGreaterThan(first);
  expect(findLabeled.mock.results.at(-1)?.type).toBe("return");
  expect(named).toHaveBeenCalledTimes(2);
});
