import { describe, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import { PROFILE_CACHE_FRESH_FOR, WARM_CACHE_FRESH_FOR } from "./store";
import {
  bounds,
  flush,
  keypair,
  metadata,
  profile,
  roster,
  scriptedTransport,
} from "./testing";
import type { HeadPersistence, SavedHead } from "./persistence";

const relay = keypair(),
  viewer = keypair();
const empty = (id: string) => [
  bounds(relay, id, "head", { has_more: false, next_cursor: null }),
];
const discovery = (ids: string[]) =>
  ids.flatMap((id) => [
    roster(relay, id, [viewer.pubkey]),
    metadata(relay, id, id),
  ]);
function memoryDisk(records: SavedHead[]): HeadPersistence {
  return {
    read: vi.fn(async () => records),
    write: vi.fn(async () => {}),
    retain: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    close: vi.fn(),
  };
}
function setup(
  options: Parameters<typeof createRelaySession>[1] = {},
  starred?: readonly string[],
) {
  const scripted = scriptedTransport(viewer.pubkey, relay.pubkey);
  if (starred)
    scripted.transport = {
      ...scripted.transport,
      decodeSidebarPreferences: async () => ({
        sections: [],
        assignments: {},
        muted: [],
        starred: Object.freeze([...starred]),
      }),
    };
  const store = createRelaySession(scripted.transport, {
    prepared: true,
    warm: true,
    ...options,
  });
  return { ...scripted, store, queries: store.session.channels };
}
/** Channel ids addressed by the currently pending reads, in issue order. */
const warmed = (
  pending: readonly {
    filters: readonly { "#h"?: readonly string[] }[];
  }[],
) =>
  pending.flatMap((entry) => [
    // A head read's notice filter addresses the same channel.
    ...new Set(entry.filters.flatMap((filter) => filter["#h"] ?? [])),
  ]);

describe("roster warming", () => {
  it("warms the roster on a cold load without any channel being opened, one background head at a time", async () => {
    const { queries, next, pending, store } = setup();
    queries.ensureList();
    next().respond(discovery(["a", "b"]));
    await flush();
    expect(store.retainedChannels()).toEqual([]);
    expect(warmed(pending)).toEqual(["a"]);
    next().respond(empty("a"));
    await flush();
    expect(warmed(pending)).toEqual(["b"]);
    next().respond(empty("b"));
    await flush();
    expect(pending).toHaveLength(0);
  });

  it("orders stale warm reads starred first, then by head recency, never-fetched last", async () => {
    const stale = Date.now() - WARM_CACHE_FRESH_FOR - 10_000;
    const disk = memoryDisk([
      {
        channelId: "b",
        savedAt: stale - 2000,
        events: empty("b"),
        profiles: [],
      },
      {
        channelId: "c",
        savedAt: stale - 1000,
        events: empty("c"),
        profiles: [],
      },
      {
        channelId: "d",
        savedAt: stale - 3000,
        events: empty("d"),
        profiles: [],
      },
    ]);
    const { store, queries, next, pending } = setup({
      persistence: disk,
      warm: false,
    });
    queries.ensureList();
    next().respond(discovery(["a", "b", "c", "d"]));
    await vi.waitFor(() => expect(store.diagnostics().heads.entries).toBe(3));
    queries.warm?.(["a"]);
    await vi.waitFor(() => expect(warmed(pending)).toEqual(["a"]));
    next().respond(empty("a"));
    await flush();
    expect(warmed(pending)).toEqual(["c"]);
    next().respond(empty("c"));
    await flush();
    expect(warmed(pending)).toEqual(["b"]);
    next().respond(empty("b"));
    await flush();
    expect(warmed(pending)).toEqual(["d"]);
    next().respond(empty("d"));
    await flush();
    expect(pending).toHaveLength(0);
  });

  it("skips warm reads for fresh restored heads while refreshing stale heads and explicit opens", async () => {
    const clock = Date.now();
    const disk = memoryDisk([
      {
        channelId: "fresh",
        savedAt: clock - 5_000,
        events: empty("fresh"),
        profiles: [],
      },
      {
        channelId: "stale",
        savedAt: clock - WARM_CACHE_FRESH_FOR - 5_000,
        events: empty("stale"),
        profiles: [],
      },
    ]);
    const { store, queries, next, pending } = setup({
      persistence: disk,
      now: () => clock,
    });
    queries.ensureList();
    next().respond(discovery(["fresh", "stale"]));
    await vi.waitFor(() => expect(store.diagnostics().heads.entries).toBe(2));
    await vi.waitFor(() => expect(warmed(pending)).toEqual(["stale"]));
    next().respond(empty("stale"));
    await flush();
    expect(pending).toHaveLength(0);
    // Opening a fresh restored channel still revalidates over the network.
    queries.ensure("fresh");
    expect(warmed(pending)).toEqual(["fresh"]);
    next().respond(empty("fresh"));
    await flush();
    expect(pending).toHaveLength(0);
  });

  it("batches profile publication once across 64 hydrated channels and skips bulk re-fetch for fresh profile snapshots", async () => {
    const clock = Date.now();
    const channelIds = Array.from({ length: 64 }, (_, index) => `ch-${index}`);
    const authors = channelIds.map(() => keypair());
    const headRecords: SavedHead[] = channelIds.map((channelId, index) => {
      const author = authors[index];
      if (!author) throw new Error("Missing test author");
      return {
        channelId,
        savedAt: clock - 5_000,
        events: empty(channelId),
        profiles: [profile(author, { name: `Author ${index}` })],
      };
    });
    const mirrorAuthors = Array.from({ length: 16 }, () => keypair());
    const mirrorEvents = mirrorAuthors.map((author, index) =>
      profile(author, { name: `Mirrored ${index}` }),
    );
    const freshDisk: HeadPersistence = {
      ...memoryDisk(headRecords),
      readProfiles: vi.fn(async () => mirrorEvents),
      readProfilesSnapshot: vi.fn(async () => ({
        events: mirrorEvents,
        savedAt: clock - 5_000,
      })),
    };
    const { store, queries, next, pending } = setup({
      persistence: freshDisk,
      now: () => clock,
    });
    let profilePublishes = 0;
    const unsubscribe = store.session.profiles.subscribe(() => {
      profilePublishes++;
    });
    await store.restore();
    expect(
      mirrorAuthors.every((author) =>
        store.session.profiles.snapshot().has(author.pubkey),
      ),
    ).toBe(true);
    // Fresh mirrored profiles skip bulk background network queries.
    expect(pending).toHaveLength(0);

    profilePublishes = 0;
    queries.ensureList();
    next().respond(discovery(channelIds));
    await vi.waitFor(() => expect(store.diagnostics().heads.entries).toBe(64));
    await vi.waitFor(() =>
      expect(
        authors.every((author) =>
          store.session.profiles.snapshot().has(author.pubkey),
        ),
      ).toBe(true),
    );
    expect(profilePublishes).toBe(1);
    unsubscribe();
    // Fresh restored heads skip background warming.
    queries.warm?.([]);
    expect(pending).toHaveLength(0);
    store.dispose();

    const staleDisk: HeadPersistence = {
      ...memoryDisk([]),
      readProfiles: vi.fn(async () => mirrorEvents),
      readProfilesSnapshot: vi.fn(async () => ({
        events: mirrorEvents,
        savedAt: clock - PROFILE_CACHE_FRESH_FOR - 5_000,
      })),
    };
    const staleRun = setup({
      persistence: staleDisk,
      now: () => clock,
    });
    await staleRun.store.restore();
    await vi.waitFor(() => expect(staleRun.pending.length).toBeGreaterThan(0));
    expect(staleRun.pending[0]?.filters[0]?.kinds).toEqual([0]);
    staleRun.store.dispose();
  });

  it("re-warming skips heads inside their freshness lease", async () => {
    const { queries, next, pending } = setup();
    queries.ensureList();
    next().respond(discovery(["a", "b"]));
    await flush();
    next().respond(empty("a"));
    await flush();
    next().respond(empty("b"));
    await flush();
    expect(pending).toHaveLength(0);
    queries.refreshList?.();
    next().respond(discovery(["a", "b"]));
    await flush();
    expect(pending).toHaveLength(0);
  });

  it("leaves open channels to demand instead of warming them", async () => {
    let clock = Date.now();
    const { queries, next, pending } = setup({ now: () => clock });
    queries.ensureList();
    next().respond(discovery(["a"]));
    await flush();
    next().respond(empty("a"));
    await flush();
    queries.ensure("a");
    expect(pending).toHaveLength(0); // The window opens from the fresh head.
    clock += 61_000; // Outlive the freshness lease.
    queries.warm?.([]);
    expect(pending).toHaveLength(0); // Demand owns the open channel.
  });
});
