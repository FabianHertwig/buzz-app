import { describe, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import { PROFILE_CACHE_FRESH_FOR, WARM_CACHE_FRESH_FOR } from "./store";
import {
  bounds,
  cachedRoster,
  flush,
  keypair,
  metadata,
  profile,
  roster,
  scriptedTransport,
  signed,
} from "./testing";
import type { HeadPersistence, SavedHead } from "./persistence";
import { eventDto } from "./events";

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
        refreshedAt: clock - 5_000,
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
    queries.warm?.([]);
    expect(pending).toHaveLength(0);
    store.dispose();

    const staleDisk: HeadPersistence = {
      ...memoryDisk([]),
      readProfiles: vi.fn(async () => mirrorEvents),
      readProfilesSnapshot: vi.fn(async () => ({
        events: mirrorEvents,
        savedAt: clock - 5_000,
        refreshedAt: clock - PROFILE_CACHE_FRESH_FOR - 5_000,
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

  it("publishes cached profiles for initialChannelId before reveal completes", async () => {
    const clock = Date.now();
    const initialAuthor = keypair();
    const otherAuthor = keypair();
    const initialProfile = profile(initialAuthor, { name: "Initial Author" });
    const otherProfile = profile(otherAuthor, { name: "Other Author" });
    let releaseOtherVerify!: () => void;
    const otherVerifyGate = new Promise<void>((resolve) => {
      releaseOtherVerify = resolve;
    });
    const scripted = scriptedTransport(viewer.pubkey, relay.pubkey);
    scripted.transport = {
      ...scripted.transport,
      verifyStored: vi.fn(async (raw: readonly unknown[]) => {
        const events = raw.map((value) => eventDto(value));
        if (events.some((event) => event.id === otherProfile.id))
          await otherVerifyGate;
        return events;
      }),
    };
    const disk: HeadPersistence = {
      ...memoryDisk([
        {
          channelId: "ch-initial",
          savedAt: clock - 5_000,
          events: empty("ch-initial"),
          profiles: [initialProfile],
        },
        {
          channelId: "ch-other",
          savedAt: clock - 10_000,
          events: empty("ch-other"),
          profiles: [otherProfile],
        },
      ]),
      roster: cachedRoster(relay.pubkey, discovery(["ch-initial", "ch-other"])),
    };
    const store = createRelaySession(scripted.transport, {
      prepared: true,
      warm: false,
      persistence: disk,
      initialChannelId: "ch-initial",
      now: () => clock,
    });
    try {
      const stopList = store.session.channels.subscribeList(() => {
        if (store.session.channels.list().channels.length)
          store.session.channels.ensure("ch-initial");
      });
      let profilePresentAtReveal = false;
      const unsubscribe = store.session.channels.subscribeWindow(
        "ch-initial",
        () => {
          if (store.session.channels.window("ch-initial").status === "ready") {
            profilePresentAtReveal = store.session.profiles
              .snapshot()
              .has(initialAuthor.pubkey);
          }
        },
      );
      await store.restore();
      expect(profilePresentAtReveal).toBe(true);
      expect(store.session.profiles.snapshot().has(initialAuthor.pubkey)).toBe(
        true,
      );
      expect(store.session.profiles.snapshot().has(otherAuthor.pubkey)).toBe(
        false,
      );
      stopList();
      unsubscribe();
      releaseOtherVerify();
      await vi.waitFor(() =>
        expect(store.session.profiles.snapshot().has(otherAuthor.pubkey)).toBe(
          true,
        ),
      );
    } finally {
      releaseOtherVerify();
      store.dispose();
    }
  });

  it("does not rewrite unchanged profile mirrors on restore and bases freshness on completed profile refreshes", async () => {
    let clock = 1_700_000_000_000;
    const alice = keypair();
    const aliceProfile = profile(alice, { name: "Alice" });
    const statusEvent = eventDto(
      signed(alice, {
        kind: 30315,
        created_at: Math.floor(clock / 1000),
        content: "In a meeting",
        tags: [["d", "general"]],
      }),
    );
    let storedRow:
      | { events: unknown[]; savedAt: number; refreshedAt?: number }
      | undefined = {
      events: [aliceProfile],
      savedAt: clock - PROFILE_CACHE_FRESH_FOR - 5_000,
    };
    const writeProfiles = vi.fn(
      async (
        events: readonly unknown[],
        optional: readonly unknown[] = [],
        options?: { refreshedAt?: number },
      ) => {
        storedRow = {
          events: [...events, ...optional],
          savedAt: clock,
          ...(typeof options?.refreshedAt === "number"
            ? { refreshedAt: options.refreshedAt }
            : {}),
        };
      },
    );
    const makeDisk = (): HeadPersistence => ({
      ...memoryDisk([]),
      readProfiles: vi.fn(async () => storedRow?.events ?? []),
      readProfilesSnapshot: vi.fn(async () => ({
        events: storedRow?.events ?? [],
        ...(storedRow?.savedAt !== undefined
          ? { savedAt: storedRow.savedAt }
          : {}),
        ...(storedRow?.refreshedAt !== undefined
          ? { refreshedAt: storedRow.refreshedAt }
          : {}),
      })),
      writeProfiles,
    });

    const first = setup({ persistence: makeDisk(), now: () => clock });
    await first.store.restore();
    await vi.waitFor(() => expect(first.pending).toHaveLength(1));
    expect(first.pending[0]?.filters[0]?.kinds).toEqual([0]);
    first.next().respond([aliceProfile]);
    await vi.waitFor(() => expect(storedRow?.refreshedAt).toBe(clock));
    first.store.dispose();

    clock += 5 * 60_000;
    writeProfiles.mockClear();
    const secondWire = scriptedTransport(viewer.pubkey, relay.pubkey, {
      statuses: true,
    });
    const secondStore = createRelaySession(secondWire.transport, {
      prepared: true,
      warm: true,
      persistence: makeDisk(),
      now: () => clock,
    });
    await secondStore.restore();
    await flush();
    expect(writeProfiles).not.toHaveBeenCalled();
    expect(secondWire.pending).toHaveLength(0);

    clock += 3 * 60_000;
    const unwatch = secondStore.session.statuses.watch([alice.pubkey]);
    await vi.waitFor(() => expect(secondWire.pending).toHaveLength(1));
    secondWire.next().respond([statusEvent]);
    await vi.waitFor(() => expect(writeProfiles).toHaveBeenCalled(), {
      timeout: 3000,
    });
    expect(storedRow?.savedAt).toBe(clock);
    expect(storedRow?.refreshedAt).toBe(1_700_000_000_000);
    unwatch();
    secondStore.dispose();

    clock = 1_700_000_000_000 + PROFILE_CACHE_FRESH_FOR + 60_000;
    writeProfiles.mockClear();
    const third = setup({ persistence: makeDisk(), now: () => clock });
    await third.store.restore();
    await vi.waitFor(() => expect(third.pending).toHaveLength(1));
    expect(third.pending[0]?.filters[0]?.kinds).toEqual([0]);
    third.next().respond([aliceProfile]);
    await vi.waitFor(() => expect(storedRow?.refreshedAt).toBe(clock));
    third.store.dispose();
  });

  it("flushes restored head profiles before an open channel adopts the head across a yield", async () => {
    const alice = keypair();
    const message = signed(alice, {
      kind: 9,
      created_at: 20,
      tags: [["h", "a"]],
      content: "hello from alice",
    });
    const aliceProfile = profile(alice, { name: "Alice" });
    const nowSpy = vi.spyOn(performance, "now");
    let fakeNow = 0;
    nowSpy.mockImplementation(() => {
      fakeNow += 20;
      return fakeNow;
    });
    const disk = memoryDisk([
      {
        channelId: "a",
        savedAt: Date.now() - 1000,
        events: [...empty("a"), message],
        profiles: [aliceProfile],
      },
    ]);
    const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
    const session = createRelaySession(wire.transport, {
      readStateFloor: () => 0,
      prepared: true,
      persistence: disk,
    });
    let observedProfileName: string | undefined;
    const unsubscribe = session.session.channels.subscribeWindow("a", () => {
      if (session.session.channels.window("a").rows.length > 0) {
        observedProfileName = session.session.profiles
          .snapshot()
          .get(alice.pubkey)?.name;
      }
    });
    try {
      session.session.channels.ensureList();
      wire.next().respond(discovery(["a"]));
      await flush();
      session.session.channels.ensure("a");
      await vi.waitFor(() =>
        expect(session.session.channels.window("a").rows).toHaveLength(1),
      );
      expect(observedProfileName).toBe("Alice");
    } finally {
      unsubscribe();
      session.dispose();
      nowSpy.mockRestore();
    }
  });
});
