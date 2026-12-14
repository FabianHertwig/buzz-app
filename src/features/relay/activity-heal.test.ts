import { afterEach, expect, test, vi } from "vitest";
import { intentWire, parseActivityRow, type ActivityRow } from "./activity-api";
import { carryIntents, muteIntents } from "./activity-carryover";
import {
  createHeal,
  HEAL_JITTER_MS,
  healIntents,
  type HealSource,
  type LocalMarks,
  localMarked,
} from "./activity-heal";
import { createActivityStore } from "./activity-store";
import {
  applied,
  holdRequests,
  CHANNEL,
  conversationRow,
  DM,
  memoryStorage,
  ROOT,
  scriptedRelay,
  totals,
} from "./activity-relay-fixture";
import { EMPTY_READ_STATE, type ReadState } from "./read-state-model";
import { UNRESOLVED_ROOT } from "./read-state-storage";
import vectors from "./relay-unread-vectors.json";
import type { UnreadCapability, UnreadSnapshot } from "./unread";
import type { LocalCover } from "./read-state-storage";

afterEach(() => vi.useRealTimers());

type HealVector = (typeof vectors.heal)[number] & {
  channel_override?: {
    set: number;
    clear: number;
    baseline: number;
    frontier: number;
  };
};

/** This installation's saved marks, with nothing marked. */
function savedMarks(
  fields: Partial<{
    state: ReadState;
    unread: Record<string, number>;
    covers: Record<string, LocalCover>;
    homes: Record<string, string>;
  }> = {},
): LocalMarks {
  const unread = fields.unread ?? {};
  return {
    state: () => fields.state ?? EMPTY_READ_STATE,
    localUnread: (key) => unread[key],
    localUnreadKeys: () => Object.keys(unread),
    localCover: (key) => fields.covers?.[key],
    home: (id) => fields.homes?.[id],
  };
}

/** NIP-RS as a vector describes it, read through the real marks rule: the
 * scope marked unread on this device (`scope`), a message in it marked
 * unread here (`message`), or a synced channel unread judged against the
 * merged read position. */
function vectorSource(vector: HealVector): HealSource {
  const target = parseActivityRow(vector.row) as ActivityRow;
  const key = target.rootId ? `thread:${target.rootId}` : target.channelId;
  const override = vector.channel_override;
  const message = `msg:${"9".repeat(64)}`;
  const marks = savedMarks({
    state: override
      ? {
          frontiers: { [key]: override.frontier },
          overrides: { [key]: override },
        }
      : EMPTY_READ_STATE,
    unread: {
      ...(vector.local_unread === "scope" ? { [key]: 1 } : {}),
      ...(vector.local_unread === "message" ? { [message]: 1 } : {}),
    },
    covers: {
      [message]: [1, 0, target.channelId, target.rootId ?? ""] as LocalCover,
    },
  });
  return {
    base: {} as UnreadCapability,
    own: () => vector.own as Record<string, number>,
    marked: (scope) => localMarked(marks, scope),
  };
}

const row = (wire: unknown) => parseActivityRow(wire) as ActivityRow;

test.each(vectors.heal.map((vector) => [vector.name, vector] as const))(
  "shared heal vector %s",
  (_, vector) => {
    const intents = healIntents([row(vector.row)], vectorSource(vector));
    expect(intents.map(intentWire)).toEqual(vector.expect);
  },
);

type CarryVector = (typeof vectors.carry)[number];

/** NIP-RS as the carryover reads it, from a vector's channels. */
function carryBase(vector: CarryVector) {
  const channel = (id: string) =>
    vector.channels.find((entry) => entry.id === id);
  return {
    snapshot: ({ channelId }: { channelId: string }) => {
      const nip = channel(channelId)?.nip_rs;
      return {
        observedCount: nip?.observed ?? 0,
        attentionCount: nip?.attention ?? 0,
        coverage: "observed",
        freshness: "observed",
        sampled: true,
        manual: nip?.manual ?? "none",
        row: {
          observedCount: nip?.observed ?? 0,
          attentionCount: nip?.attention ?? 0,
          threadCount: 0,
          markedCount: nip?.marked ?? 0,
        },
      } as UnreadSnapshot;
    },
    activity: (channelId: string) => ({
      items: (channel(channelId)?.threads ?? []).map((thread) => ({
        channelId,
        rootId: thread.root,
        unreadCount: thread.unread_count,
      })),
    }),
  } as unknown as UnreadCapability;
}

test.each(vectors.carry.map((vector) => [vector.name, vector] as const))(
  "shared carry vector %s",
  async (_, vector) => {
    const relay = scriptedRelay();
    relay.read({
      rows: vector.rows,
      totals: totals(),
      next: null,
      marker: "1.0",
    });
    const store = createActivityStore({
      host: relay.host,
      storage: memoryStorage(),
    });
    await store.sync();
    const muted = new Set(
      vector.channels.filter((entry) => entry.muted).map((entry) => entry.id),
    );
    const source = {
      base: carryBase(vector),
      readState: () => vector.state as unknown as ReadState,
      channels: () =>
        vector.channels.map((entry) => ({ id: entry.id, dm: entry.dm })),
      confirmed: () => true,
      muted: () => muted,
      // The vectors' NIP-RS evidence decides every channel, so no relay
      // preview is ever weighed against the viewer.
      viewer: "",
    };
    expect(muteIntents(muted, store).map(intentWire)).toEqual(
      vector.expect_mutes,
    );
    expect(carryIntents(source, store).map(intentWire)).toEqual(vector.expect);
  },
);

const READ = 1796742805;
const savedList = (flags: Record<string, boolean>) =>
  memoryStorage(
    {
      v: 1,
      marker: "1.0",
      rows: [conversationRow(CHANNEL), conversationRow(DM, { kind: "dm" })],
      totals: totals({ channel: 1, dm: 1 }),
    },
    { v: 1, mutesMoved: true, ...flags },
  );

function healSource(
  status: "reconciled" | "error" = "reconciled",
  own: Record<string, number> = { [CHANNEL]: READ },
): HealSource {
  return {
    base: {
      sync: () => ({
        capability: "frontier-sync",
        status,
        completeness: status === "error" ? "unknown" : "snapshot",
      }),
      ensure: async () => {},
    } as unknown as UnreadCapability,
    own: () => own,
    marked: () => false,
  };
}

const since = { rows: [], totals: null, marker: "2.0" };
const sentIntents = (relay: ReturnType<typeof scriptedRelay>) =>
  relay
    .writes()
    .map((request) => (request.body as { intents: unknown[] }).intents);

test("on a later start the heal waits out its jitter, marks once and is saved", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  const storage = savedList({ carried: true });
  const store = createActivityStore({ host: relay.host, storage });
  relay.read(since);
  await store.sync();
  const heal = createHeal(healSource(), store, () => 0.5);
  await heal.run();
  expect(relay.writes()).toEqual([]);
  relay.write(applied(1));
  relay.read(since);
  await vi.advanceTimersByTimeAsync(HEAL_JITTER_MS / 2);
  await heal.run();
  // Only the channel this device's own reads cover; the DM has none.
  expect(sentIntents(relay)).toEqual([
    [
      {
        type: "mark_through",
        target: { channel_id: CHANNEL },
        message_id: "a".repeat(64),
      },
    ],
  ]);
  expect(store.snapshot().healed).toBe(true);
  expect(storage.flags.value).toMatchObject({ carried: true, healed: true });
  await heal.run();
  const restarted = createActivityStore({ host: relay.host, storage });
  relay.read(since);
  await restarted.sync();
  await createHeal(healSource(), restarted, () => 0).run();
  await vi.advanceTimersByTimeAsync(HEAL_JITTER_MS);
  expect(relay.writes()).toHaveLength(1);
});

test("the heal never runs in the start that carried, before a read answers, or before NIP-RS settles", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  const fresh = createActivityStore({
    host: relay.host,
    storage: savedList({ carried: false }),
  });
  relay.read(since);
  await fresh.sync();
  fresh.settleCarryover();
  await createHeal(healSource(), fresh, () => 0).run();

  const unread = createActivityStore({
    host: relay.host,
    storage: savedList({ carried: true }),
  });
  await createHeal(healSource(), unread, () => 0).run();
  relay.read(since);
  await unread.sync();
  await createHeal(healSource("error"), unread, () => 0).run();
  await vi.advanceTimersByTimeAsync(HEAL_JITTER_MS);
  expect(relay.writes()).toEqual([]);
  expect(fresh.snapshot().healed).toBe(false);
  expect(unread.snapshot().healed).toBe(false);
});

test("an unknown outcome is resent with the same operands, and the heal settles once it is known", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  const store = createActivityStore({
    host: relay.host,
    storage: savedList({ carried: true }),
  });
  relay.read(since);
  await store.sync();
  const heal = createHeal(healSource(), store, () => 0);
  await heal.run();
  relay.write({ outcomes: [{ status: "unknown", retryable: true }] });
  relay.read(since);
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  await vi.advanceTimersByTimeAsync(0);
  await heal.run();
  expect(store.snapshot().healed).toBe(false);
  await vi.advanceTimersByTimeAsync(2000);
  await heal.run();
  const [first, again] = sentIntents(relay);
  expect(again).toEqual(first);
  expect(sentIntents(relay)).toHaveLength(2);
  expect(store.snapshot().healed).toBe(true);
});

test("the heal waits for a mark still in flight rather than count its row read", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  const store = createActivityStore({
    host: relay.host,
    storage: savedList({ carried: true }),
  });
  relay.read(since);
  await store.sync();
  const held = holdRequests(relay, "write");
  const mark = {
    type: "mark_through",
    target: { channelId: CHANNEL },
    messageId: "a".repeat(64),
  } as const;
  const sent = store.send([mark]);
  const heal = createHeal(healSource(), store, () => 0);
  await heal.run();
  await vi.advanceTimersByTimeAsync(0);
  await heal.run();
  expect(held.waiting()).toBe(true);
  expect(store.snapshot().healed).toBe(false);
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  relay.read(since);
  held.release();
  await sent;
  await vi.advanceTimersByTimeAsync(2000);
  await heal.run();
  // Only the hand mark went out; the heal found nothing left to send.
  expect(sentIntents(relay)).toHaveLength(1);
  expect(store.snapshot().healed).toBe(true);
});

test("manual unread is read from the saved marks: scope, synced and message marks, each in its own scope", () => {
  const other = "f".repeat(64);
  const thread = { channelId: CHANNEL, rootId: ROOT };
  const scoped = savedMarks({ unread: { [`thread:${ROOT}`]: 3 } });
  expect(localMarked(scoped, thread)).toBe(true);
  expect(localMarked(scoped, { channelId: CHANNEL })).toBe(false);
  const synced = savedMarks({
    state: {
      frontiers: { [CHANNEL]: 5 },
      overrides: { [CHANNEL]: { set: 9, clear: 0, baseline: 5 } },
    },
  });
  expect(localMarked(synced, { channelId: CHANNEL })).toBe(true);
  expect(localMarked(synced, { channelId: DM })).toBe(false);
  const message = (cover: LocalCover) =>
    savedMarks({
      unread: { [`msg:${"1".repeat(64)}`]: 1 },
      covers: { [`msg:${"1".repeat(64)}`]: cover },
    });
  const inThread = message([1, 0, CHANNEL, ROOT]);
  expect(localMarked(inThread, thread)).toBe(true);
  expect(localMarked(inThread, { channelId: CHANNEL, rootId: other })).toBe(
    false,
  );
  expect(localMarked(inThread, { channelId: CHANNEL })).toBe(true);
  expect(localMarked(inThread, { channelId: DM })).toBe(false);
  const pending = message([1, 0, CHANNEL, UNRESOLVED_ROOT]);
  expect(localMarked(pending, { channelId: CHANNEL, rootId: other })).toBe(
    true,
  );
  expect(localMarked(message([1, 0, CHANNEL, ""]), thread)).toBe(false);
  const homed = savedMarks({
    unread: { [`msg:${"4".repeat(64)}`]: 1 },
    homes: { ["4".repeat(64)]: DM },
  });
  expect(localMarked(homed, { channelId: DM })).toBe(true);
  // A message mark whose channel is unknown counts nowhere.
  const unknown = savedMarks({ unread: { [`msg:${"5".repeat(64)}`]: 1 } });
  expect(localMarked(unknown, { channelId: CHANNEL })).toBe(false);
});
