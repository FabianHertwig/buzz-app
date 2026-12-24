import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { bindRelayActivity } from "./activity-binding";
import type { CarryoverSource } from "./activity-carryover";
import { createFollowRelay } from "./activity-follows";
import {
  CHANNEL,
  createTestStore,
  disposeStores,
  DM,
  firstPage,
  hex,
  holdWrites,
  markUnread,
  memoryStorage,
  ROOT,
  scriptedRelay,
} from "./activity-relay-fixture";
import type { RelayEvent } from "./events";
import {
  relayChoices,
  type FollowEntry,
  type RelayFollows,
} from "./follow-sync";
import type { OwnSink } from "./live";
import type { UnreadCapability } from "./unread";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  disposeStores();
  vi.useRealTimers();
});

const KEY = `${CHANNEL}:${ROOT}`;
const page = (follows: unknown[], next: number, extra = {}) => ({
  follows,
  next,
  more: false,
  reset: false,
  ...extra,
});
const wire = (follow: string, at: number, root = ROOT) => ({
  channel_id: CHANNEL,
  root_id: root,
  follow,
  at,
});
const intent = (follow: string, at: number, root = ROOT) => ({
  type: "set_follow",
  target: { channel_id: CHANNEL, root_id: root },
  follow,
  at,
});

/** The client's synced choices, and what it learned from the relay. */
function harness(
  local: Record<string, FollowEntry> = {},
  options: { followSync?: boolean } = { followSync: true },
  postWriteSyncDebounceMs = 0,
) {
  const relay = scriptedRelay(options);
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    postWriteSyncDebounceMs,
  });
  const entries = new Map(Object.entries(local));
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const own = new Map<string, FollowEntry>();
  const seen: RelayFollows[] = [];
  const channels = [{ id: CHANNEL, dm: false }];
  const follows = createFollowRelay({
    store,
    choices: {
      entries: () => new Map(entries),
      own: () => own,
      setRelay: (next) => {
        seen.push(next);
        notify();
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    channels: () => channels,
    random: () => 0,
  });
  return {
    relay,
    store,
    follows,
    channels,
    published: () => seen.length,
    known: () =>
      Object.fromEntries(
        [...(seen.at(-1) ?? [])].map(([key, { follow, at }]) => [
          key,
          { follow, at },
        ]),
      ),
    /** What the app shows. */
    shown: () =>
      Object.fromEntries(relayChoices(seen.at(-1) ?? new Map(), entries)),
    choose(key: string, entry: FollowEntry) {
      own.set(key, entry);
      entries.set(key, entry);
      notify();
    },
    /** A choice from another device arrives over NIP-RS. */
    peer(key: string, entry: FollowEntry) {
      entries.set(key, entry);
      notify();
    },
    sent: () =>
      relay
        .writes()
        .map((write) => (write.body as { intents: unknown[] }).intents),
    paths: () =>
      relay
        .reads()
        .map((read) => read.path)
        .filter((path) => path.startsWith("/me/follows")),
    settle: () => vi.advanceTimersByTimeAsync(0),
  };
}

it("imports each choice the relay lacks or has older, with its own time", async () => {
  const [newer, same, tied, dm] = ["1", "2", "3", "4"].map(hex) as [
    string,
    string,
    string,
    string,
  ];
  const h = harness({
    [KEY]: { follow: true, at: 0 },
    [`${CHANNEL}:${newer}`]: { follow: false, at: 50 },
    [`${CHANNEL}:${same}`]: { follow: true, at: 50 },
    [`${CHANNEL}:${tied}`]: { follow: false, at: 50 },
    // Not a member, not a relay channel, and a DM's, which stay on NIP-RS.
    [`${hex("9").slice(0, 8)}-1111-4111-8111-111111111111:${ROOT}`]: {
      follow: true,
      at: 9,
    },
    [`room:${ROOT}`]: { follow: true, at: 9 },
    [`${DM}:${dm}`]: { follow: true, at: 9 },
  });
  h.channels.push({ id: DM, dm: true });
  h.relay.read(
    page(
      [
        wire("followed", 60, newer),
        wire("auto", 50, same),
        wire("followed", 50, tied),
      ],
      7,
    ),
  );
  h.relay.write({ outcomes: ["applied", "applied"], rows: [] });
  await h.follows.read();
  await h.settle();
  expect(h.sent()).toEqual([
    [intent("followed", 0), intent("unfollowed", 50, tied)],
  ]);
  expect(h.known()).toEqual({
    [KEY]: { follow: "followed", at: 0 },
    [`${CHANNEL}:${newer}`]: { follow: "followed", at: 60 },
    [`${CHANNEL}:${same}`]: { follow: "auto", at: 50 },
    [`${CHANNEL}:${tied}`]: { follow: "unfollowed", at: 50 },
  });
});

it.each([
  ["unfollowed", 90],
  ["auto", 80],
])(
  "sends a live choice once, and takes the one the relay kept (%s at %i)",
  async (follow, at) => {
    const h = harness();
    h.relay.read(page([], 3));
    await h.follows.read();
    h.relay.write({
      outcomes: ["applied"],
      rows: [],
      follows: [wire(follow, at)],
    });
    h.choose(KEY, { follow: true, at: 80 });
    await h.settle();
    h.choose(KEY, { follow: true, at: 80 });
    await h.settle();
    expect(h.sent()).toEqual([[intent("followed", 80)]]);
    expect(h.known()).toEqual({ [KEY]: { follow, at } });
  },
);

it.each([
  ["unfollowed", 80],
  ["unfollowed", 90],
  ["auto", 80],
])(
  "a write's older answer does not undo a choice read meanwhile (%s at %i)",
  async (follow, at) => {
    const h = harness({ [KEY]: { follow: true, at: 80 } });
    const held = holdWrites(h.relay);
    h.relay.read(page([], 3));
    await h.follows.read();
    await held.arrived();
    h.relay.read(page([wire(follow, at)], 5));
    await h.follows.read();
    h.relay.write({
      outcomes: ["applied"],
      rows: [],
      follows: [wire("followed", 80)],
    });
    held.release();
    await h.settle();
    expect(h.known()).toEqual({ [KEY]: { follow, at } });
    expect(h.sent()).toHaveLength(1);
  },
);

it("sends an unfollow made in the same second as a follow already sent", async () => {
  const h = harness({ [KEY]: { follow: true, at: 80 } });
  h.relay.read(page([], 3));
  h.relay.write({ outcomes: ["applied"], rows: [] });
  await h.follows.read();
  await h.settle();
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.choose(KEY, { follow: false, at: 80 });
  await h.settle();
  expect(h.sent()).toEqual([
    [intent("followed", 80)],
    [intent("unfollowed", 80)],
  ]);
});

it("takes a reset made in the same second as a follow already sent", async () => {
  const h = harness({ [KEY]: { follow: true, at: 80 } });
  h.relay.read(page([], 3));
  h.relay.write({ outcomes: ["applied"], rows: [] });
  await h.follows.read();
  await h.settle();
  h.relay.read(page([wire("auto", 80)], 4));
  await h.follows.read();
  expect(h.known()).toEqual({ [KEY]: { follow: "auto", at: 80 } });
});

it("waits longer after each failed write, though the read before it works", async () => {
  const h = harness({ [KEY]: { follow: true, at: 80 } });
  h.relay.host.request = async (path, body) => {
    h.relay.sent.push({ path, body });
    return body === undefined
      ? new Response(JSON.stringify(page([], 3)))
      : new Response("{}", { status: 503 });
  };
  await h.follows.read();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  // Doubling from 1 s: 0, 1, 3, 7, 15, 31, 63, 127, 255, 405, 555 s.
  expect(h.sent()).toHaveLength(11);
  expect(h.paths()).toHaveLength(11);
});

it("after a refusal for good sends nothing until a later trigger reads", async () => {
  const h = harness({ [KEY]: { follow: true, at: 80 } });
  h.relay.read(page([], 3));
  h.relay.write({}, { status: 403 });
  await h.follows.readIfStale();
  await vi.advanceTimersByTimeAsync(59_000);
  h.choose(KEY, { follow: false, at: 90 });
  await h.follows.readIfStale();
  expect(h.relay.sent).toHaveLength(2);
  h.relay.read(page([], 3));
  h.relay.write({ outcomes: ["applied"], rows: [] });
  await vi.advanceTimersByTimeAsync(1_000);
  await h.follows.readIfStale();
  await h.settle();
  expect(h.sent().at(-1)).toEqual([intent("unfollowed", 90)]);
});

it("retries an unknown outcome with the same time, after reading what changed", async () => {
  const h = harness({ [KEY]: { follow: true, at: 80 } });
  h.relay.read(page([], 3));
  h.relay.write({}, { status: 503 });
  await h.follows.read();
  await h.settle();
  // Meanwhile another device unfollowed it.
  h.relay.read(page([wire("unfollowed", 90)], 4));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.paths()).toEqual([
    "/me/follows?after=0&limit=500",
    "/me/follows?after=3&limit=500",
  ]);
  expect(h.sent()).toHaveLength(1);
  expect(h.known()).toEqual({ [KEY]: { follow: "unfollowed", at: 90 } });
});

it("does not repeat a refused choice until the channel is joined again", async () => {
  const h = harness({ [KEY]: { follow: true, at: 80 } });
  h.relay.read(page([], 3));
  h.relay.write({ outcomes: ["blocked"], rows: [] });
  await h.follows.read();
  await h.settle();
  h.choose(KEY, { follow: true, at: 80 });
  await h.settle();
  expect(h.sent()).toHaveLength(1);
  // Nothing changed there, so the list is not read.
  expect(h.relay.reads()).toHaveLength(1);
  expect(h.known()).toEqual({});
  h.relay.read(page([], 3));
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.follows.joined(new Set([CHANNEL]));
  await h.follows.read();
  await h.settle();
  expect(h.paths().at(-1)).toBe("/me/follows?after=0&limit=500");
  expect(h.sent()).toHaveLength(2);
});

it("reads every page, keeps its position over a failure, and starts over on reset", async () => {
  const h = harness();
  h.relay.read(page([wire("followed", 1)], 5, { more: true }));
  h.relay.read({}, { status: 500 });
  await h.follows.read();
  // Nothing is sent, or known, from half a read.
  expect(h.known()).toEqual({});
  h.relay.read(page([wire("followed", 2, hex("1"))], 9));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(Object.keys(h.known())).toHaveLength(2);
  // Later too: the retry has nothing new, but the first page still counts.
  h.relay.read(page([wire("unfollowed", 3)], 12, { more: true }));
  h.relay.read({}, { status: 500 });
  await h.follows.read();
  h.relay.read(page([], 12));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.known()[KEY]).toEqual({ follow: "unfollowed", at: 3 });
  h.relay.read(page([], 0, { reset: true }));
  h.relay.read(page([wire("followed", 4)], 2));
  await h.follows.read();
  expect(h.paths()).toEqual(
    [0, 5, 5, 9, 12, 12, 12, 0].map(
      (after) => `/me/follows?after=${after}&limit=500`,
    ),
  );
  expect(h.known()).toEqual({ [KEY]: { follow: "followed", at: 4 } });
});

it("a join during a read is followed by one from the start", async () => {
  const h = harness();
  h.relay.read(page([], 5));
  h.relay.read(page([wire("followed", 1)], 5));
  const reading = h.follows.read();
  h.follows.joined(new Set([CHANNEL]));
  void h.follows.read();
  await reading;
  expect(h.paths()).toEqual(
    [0, 0].map((after) => `/me/follows?after=${after}&limit=500`),
  );
  expect(h.known()).toEqual({ [KEY]: { follow: "followed", at: 1 } });
});

it("a join during a read or an import pauses the import until its own read", async () => {
  const roots = Array.from({ length: 101 }, (_, index) =>
    index.toString(16).padStart(64, "0"),
  );
  const last = roots[100] as string;
  const h = harness(
    Object.fromEntries(
      roots.map((root) => [`${CHANNEL}:${root}`, { follow: true, at: 80 }]),
    ),
  );
  const joined = h.channels.splice(0);
  h.relay.read(page([], 3));
  const reading = h.follows.read();
  h.channels.push(...joined);
  h.follows.joined(new Set([CHANNEL]));
  await reading;
  await h.settle();
  expect(h.sent()).toEqual([]);
  // Its own read, then a second join and its read while the first batch is out.
  const held = holdWrites(h.relay);
  h.relay.read(page([], 3));
  await h.follows.read();
  await held.arrived();
  h.follows.joined(new Set([CHANNEL]));
  let answer = () => {};
  vi.spyOn(h.store, "readFollows").mockReturnValueOnce(
    new Promise((resolve) => {
      answer = () =>
        resolve({
          follows: [
            { channelId: CHANNEL, rootId: last, follow: "followed", at: 80 },
          ],
          next: 4,
          more: false,
          reset: false,
        });
    }),
  );
  const rereading = h.follows.read();
  h.relay.write({ outcomes: Array(100).fill("applied"), rows: [] });
  held.release();
  await h.settle();
  expect(held.waiting()).toBe(false);
  answer();
  await rereading;
  await h.settle();
  expect(held.waiting()).toBe(false);
  expect(h.sent()).toHaveLength(1);
});

it("after a join, only a choice made here goes out before the read from the start", async () => {
  const joined = `${DM}:${ROOT}`;
  const peer = `${CHANNEL}:${hex("1")}`;
  const h = harness({ [joined]: { follow: true, at: 80 } });
  h.relay.read(page([], 3));
  await h.follows.read();
  h.channels.push({ id: DM, dm: false });
  h.follows.joined(new Set([DM]));
  h.peer(peer, { follow: true, at: 80 });
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.choose(KEY, { follow: false, at: 90 });
  await h.settle();
  expect(h.sent()).toEqual([[intent("unfollowed", 90)]]);
  expect(h.paths()).toHaveLength(1);
  h.relay.read(page([], 4));
  h.relay.write({ outcomes: ["applied", "applied"], rows: [] });
  await h.follows.read();
  await h.settle();
  expect(h.sent()[1]).toHaveLength(2);
});

it("sends nothing to a relay that does not sync follows", async () => {
  const h = harness({ [KEY]: { follow: true, at: 1 } }, {});
  h.relay.read(firstPage([]));
  await h.follows.read();
  h.follows.joined(new Set([CHANNEL]));
  await h.follows.read();
  await h.settle();
  expect(h.relay.sent).toEqual([]);
});

it("ignores only the choices dated more than a day ahead, and sends none", async () => {
  const now = Math.floor(Date.now() / 1000);
  const h = harness({ [KEY]: { follow: false, at: 0xffffffff } });
  h.relay.read(
    page(
      [
        wire("followed", 0xfffffffe),
        wire("followed", now + 90_000, hex("1")),
        wire("followed", now + 80_000, hex("2")),
      ],
      5,
    ),
  );
  await h.follows.read();
  await h.settle();
  expect(h.known()).toEqual({
    [`${CHANNEL}:${hex("2")}`]: { follow: "followed", at: now + 80_000 },
  });
  expect(h.sent()).toEqual([]);
});

it("a join reads again after a refusal for good", async () => {
  const h = harness();
  h.relay.read({}, { status: 403 });
  await h.follows.read();
  h.relay.read(page([wire("followed", 1)], 5));
  h.follows.joined(new Set([CHANNEL]));
  await h.follows.read();
  await h.settle();
  expect(h.known()).toEqual({ [KEY]: { follow: "followed", at: 1 } });
});

/** A bound store whose relay has no follows. */
function boundRelay(readStateSignal = false, postWriteSyncDebounceMs = 0) {
  const relay = scriptedRelay({ followSync: true, readStateSignal });
  const server = { listDown: false, listTakes: 0, writeTakes: 0, wait: 0 };
  const after = (ms: number) =>
    ms ? new Promise((done) => setTimeout(done, ms)) : undefined;
  relay.host.request = async (path, body) => {
    relay.sent.push({ path, body });
    if (body !== undefined) {
      await after(server.writeTakes);
      return new Response(
        JSON.stringify({ outcomes: ["applied"], rows: [], signal: "mine" }),
      );
    }
    if (path.startsWith("/me/follows"))
      return new Response(JSON.stringify(page([], 3)));
    const down = server.listDown;
    await after(server.listTakes);
    return down
      ? new Response("{}", { status: 503 })
      : new Response(JSON.stringify(firstPage([])));
  };
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    postWriteSyncDebounceMs,
    random: () => 0.5,
  });
  const channels: { id: string; dm: boolean; pending?: true }[] = [];
  const known = { confirmed: false };
  const own = new Map<string, FollowEntry>();
  let roster = () => {};
  let chosen = () => {};
  let sink: OwnSink | undefined;
  const never = () => () => {};
  const target = new EventTarget();
  const bound = bindRelayActivity({
    store,
    source: {
      base: {
        sync: () => ({
          capability: "frontier-sync",
          status: "loading",
          completeness: "partial",
        }),
        subscribeSync: never,
        ensure: async () => {},
      } as unknown as UnreadCapability,
      viewer: "a".repeat(64),
      planCarryover: async () => ({ kind: "waiting" }),
      subscribeEvidence: never,
      channels: () => channels,
      confirmed: () => known.confirmed,
      muted: () => undefined,
    } as unknown as CarryoverSource,
    follows: {
      entries: () => own,
      own: () => own,
      setRelay: () => {},
      subscribe: (listener) => {
        chosen = listener;
        return () => {};
      },
    },
    relayAuthor: "b".repeat(64),
    follow: (_filters, next) => {
      sink = next;
      return () => {};
    },
    sentHere: () => false,
    author: () => undefined,
    canParticipate: () => true,
    followed: () => false,
    subscribeRoster: (listener) => {
      roster = listener;
      return () => {};
    },
    subscribeMuted: never,
    random: () => server.wait,
    target: target as unknown as Window,
  });
  onTestFinished(() => bound.dispose());
  const reads = () =>
    relay.sent
      .map(({ path }) => path)
      .filter((path) => path.startsWith("/me/follows"))
      .map((path) => new URLSearchParams(path.split("?")[1]).get("after"));
  return {
    relay,
    server,
    store,
    channels,
    known,
    target,
    bound,
    reads,
    roster: () => roster(),
    choose(key: string, entry: FollowEntry) {
      own.set(key, entry);
      chosen();
    },
    sink: () => sink,
    settle: () => vi.advanceTimersByTimeAsync(20),
  };
}

it("reads follows after a working list read, on each reconnect and join, and on focus at most once a minute", async () => {
  const h = boundRelay();
  const { server, channels, known, target, bound, reads, roster, settle } = h;
  server.listDown = true;
  await settle();
  expect(reads()).toEqual([]);
  server.listDown = false;
  await vi.advanceTimersByTimeAsync(10_000);
  // Not until the channel list is known, so any later channel is a join.
  channels.push({ id: CHANNEL, dm: false });
  roster();
  target.dispatchEvent(new Event("focus"));
  await settle();
  expect(reads()).toEqual([]);
  // One read covers the start and a channel that comes with the confirmation.
  channels.push({ id: "other", dm: false });
  known.confirmed = true;
  roster();
  await settle();
  expect(reads()).toEqual(["0"]);
  // A Solo chat started here is no join, nor is its confirmation.
  channels.push({ id: "solo", dm: false, pending: true });
  roster();
  channels[2] = { id: "solo", dm: false };
  roster();
  await settle();
  expect(reads()).toEqual(["0"]);
  bound.reconnect();
  await settle();
  expect(reads()).toEqual(["0", "3"]);
  channels.push({ id: DM, dm: true });
  roster();
  await settle();
  expect(reads()).toEqual(["0", "3", "0"]);
  await vi.advanceTimersByTimeAsync(60_000);
  target.dispatchEvent(new Event("focus"));
  target.dispatchEvent(new Event("focus"));
  await settle();
  expect(reads()).toEqual(["0", "3", "0", "3"]);
  // A focus while a channel's details load waits for them, and has the same
  // limit.
  const focusWhileLoading = async () => {
    known.confirmed = false;
    target.dispatchEvent(new Event("focus"));
    await settle();
    expect(reads()).toHaveLength(4);
    known.confirmed = true;
    roster();
    await settle();
  };
  await focusWhileLoading();
  expect(reads()).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(60_000);
  await focusWhileLoading();
  expect(reads()).toHaveLength(5);
  // A join while a reconnect reads the list shares its follow read.
  bound.reconnect();
  vi.advanceTimersByTime(0);
  channels.push({ id: "another", dm: false });
  roster();
  await settle();
  expect(reads().slice(5)).toEqual(["0"]);
});

it("a reconnect's follow read waits for the list read that replaces its own, and holds back no other", async () => {
  const h = boundRelay();
  h.channels.push({ id: CHANNEL, dm: false });
  h.known.confirmed = true;
  await h.settle();
  expect(h.reads()).toEqual(["0"]);
  // That list read fails: the follows wait for the retry.
  Object.assign(h.server, { listDown: true, listTakes: 10 });
  h.bound.reconnect();
  void h.store.sync();
  await h.settle();
  expect(h.reads()).toEqual(["0"]);
  h.server.listDown = false;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.reads()).toEqual(["0", "3"]);
  // A focus and a join during the wait read at once, and the join's read is
  // also the reconnect's.
  h.server.wait = 0.5;
  h.bound.reconnect();
  h.target.dispatchEvent(new Event("focus"));
  await h.settle();
  expect(h.reads()).toEqual(["0", "3", "3"]);
  h.channels.push({ id: "other", dm: false });
  h.roster();
  await h.settle();
  expect(h.reads()).toEqual(["0", "3", "3", "0"]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.reads()).toHaveLength(4);
});

it("a follow's own signal waits for its answer, and a renewed signal reads no follows", async () => {
  const h = boundRelay(true);
  h.channels.push({ id: CHANNEL, dm: false });
  h.known.confirmed = true;
  h.bound.reconnect();
  h.sink()?.eose();
  await vi.advanceTimersByTimeAsync(20_000);
  const follows = h.reads().length;
  const lists = () => h.relay.reads().length - h.reads().length;
  const before = lists();
  h.server.writeTakes = 1_500;
  h.choose(KEY, { follow: true, at: 10 });
  h.sink()?.event({
    kind: 24260,
    pubkey: "b".repeat(64),
    tags: [["p", "a".repeat(64)]],
    content: "mine",
  } as unknown as RelayEvent);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.relay.writes()).toHaveLength(1);
  // Only the read after the follow.
  expect(lists()).toBe(before + 1);
  h.sink()?.closed("disconnected: renewed");
  await h.settle();
  h.sink()?.eose();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(lists()).toBe(before + 2);
  expect(h.reads()).toHaveLength(follows);
});

it("shows the newest choice, the relay's or a synced one", async () => {
  const [other, dm] = ["1", "2"].map(hex) as [string, string];
  const OTHER = `${CHANNEL}:${other}`;
  const h = harness({ [KEY]: { follow: true, at: 10 } });
  h.channels.push({ id: DM, dm: true });
  expect(h.shown()).toEqual({ [KEY]: true });
  const held = holdWrites(h.relay);
  h.relay.read(page([wire("followed", 20, other)], 3));
  h.relay.write({ outcomes: ["applied"], rows: [] });
  await h.follows.read();
  await held.arrived();
  // Read, but not imported yet.
  expect(h.shown()).toEqual({ [KEY]: true, [OTHER]: true });
  held.release();
  await h.settle();
  expect(h.shown()).toEqual({ [KEY]: true, [OTHER]: true });

  // A reset on the relay is not undone by the older synced choice.
  h.relay.read(page([wire("auto", 30)], 5));
  await h.follows.read();
  expect(h.shown()).toEqual({ [OTHER]: true });

  // Shown before the relay answers, and a DM's though the relay has none.
  h.relay.write({}, { status: 503 });
  h.choose(OTHER, { follow: false, at: 40 });
  h.peer(`${DM}:${dm}`, { follow: true, at: 40 });
  await h.settle();
  expect(h.shown()).toEqual({ [OTHER]: false, [`${DM}:${dm}`]: true });
});

it("reads for a choice from another device, and sends it only if the relay lacks it", async () => {
  const h = harness();
  h.relay.read(page([], 3));
  await h.follows.read();
  await h.settle();
  h.relay.read(page([wire("followed", 50)], 5));
  h.peer(KEY, { follow: true, at: 50 });
  await h.settle();
  expect(h.paths()).toHaveLength(2);
  expect(h.sent()).toEqual([]);
  expect(h.shown()).toEqual({ [KEY]: true });

  h.relay.read({}, { status: 503 });
  h.peer(KEY, { follow: false, at: 60 });
  await h.settle();
  // Shown though the read for it failed.
  expect(h.shown()).toEqual({ [KEY]: false });
  expect(h.sent()).toEqual([]);
  h.relay.read(page([], 5));
  h.relay.write({ outcomes: ["applied"], rows: [] });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.sent()).toEqual([[intent("unfollowed", 60)]]);
});

it.each([1, 0])(
  "reads again for another device's choice that arrives during a read with %i to send",
  async (count) => {
    const h = harness(count ? { [KEY]: { follow: true, at: 10 } } : {});
    const other = hex("1");
    h.relay.read(page([], 3));
    const reading = h.follows.read();
    h.peer(`${CHANNEL}:${other}`, { follow: true, at: 20 });
    if (count) {
      h.relay.write({ outcomes: ["applied"], rows: [] });
      h.relay.read(firstPage([]));
    }
    h.relay.read(page([wire("followed", 20, other)], 5));
    await reading;
    await h.settle();
    expect(h.paths()).toHaveLength(2);
    expect(h.sent()).toEqual(count ? [[intent("followed", 10)]] : []);
  },
);

it("a mark does not wait for a follow being sent", async () => {
  const h = harness();
  h.store.setCarried();
  h.store.setNipRsSettled();
  h.relay.read(page([], 3));
  await h.follows.read();
  const held = holdWrites(h.relay);
  h.choose(KEY, { follow: true, at: 10 });
  await held.arrived();
  void h.store.send([markUnread]);
  await h.settle();
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.relay.write({ outcomes: ["applied"], rows: [] });
  held.release();
  await h.settle();
  expect(h.sent()).toHaveLength(2);
});

it("a follow's Activity read covers the one a mark was waiting for", async () => {
  const h = harness({}, { followSync: true }, 1_000);
  h.store.setCarried();
  h.store.setNipRsSettled();
  h.relay.read(page([], 3));
  await h.follows.read();
  h.relay.write({ outcomes: ["applied"], rows: [] });
  await h.store.send([markUnread]);
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.relay.read(firstPage([]));
  h.choose(KEY, { follow: true, at: 10 });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(h.sent()).toHaveLength(2);
  const lists = h.relay
    .reads()
    .filter(({ path }) => path.startsWith("/me/activity"));
  expect(lists).toHaveLength(1);
});

it("does not publish a read that brings nothing new", async () => {
  const h = harness();
  h.relay.read(page([wire("followed", 1)], 3));
  await h.follows.read();
  await h.settle();
  const published = h.published();
  h.relay.read(page([wire("followed", 1)], 4));
  await h.follows.read();
  await h.settle();
  expect(h.published()).toBe(published);
});

it("never sends a choice made here that a newer one replaced, so two refusals can't alternate", async () => {
  const h = harness();
  h.choose(KEY, { follow: true, at: 10 });
  h.peer(KEY, { follow: false, at: 20 });
  h.relay.read(page([], 3));
  h.relay.write({ outcomes: ["invalid"], rows: [] });
  await h.follows.read();
  await h.settle();
  expect(h.sent()).toEqual([[intent("unfollowed", 20)]]);
  expect(h.paths()).toHaveLength(1);
  expect(h.shown()).toEqual({ [KEY]: false });
});

it("a join does not resend another channel's refusal, nor an invalid choice", async () => {
  const h = harness({
    [KEY]: { follow: true, at: 80 },
    [`${CHANNEL}:${hex("1")}`]: { follow: true, at: 80 },
  });
  h.relay.read(page([], 3));
  h.relay.write({ outcomes: ["blocked", "invalid"], rows: [] });
  await h.follows.read();
  await h.settle();
  h.relay.read(page([], 3));
  h.follows.joined(new Set([DM]));
  await h.follows.read();
  await h.settle();
  expect(h.sent()).toHaveLength(1);
  h.relay.read(page([], 3));
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.follows.joined(new Set([CHANNEL]));
  await h.follows.read();
  await h.settle();
  // An unfollow made in the same second is a different choice.
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.choose(`${CHANNEL}:${hex("1")}`, { follow: false, at: 80 });
  await h.settle();
  expect(h.sent().slice(1)).toEqual([
    [intent("followed", 80)],
    [intent("unfollowed", 80, hex("1"))],
  ]);
});

it("reconnect clears network and 5xx backoff for reads and writes after the spread without undercutting Retry-After", async () => {
  vi.setSystemTime(1_000_000);
  const h = boundRelay();
  h.store.setCarried(true);
  h.store.setNipRsSettled(true);
  h.channels.push({ id: CHANNEL, dm: false });
  h.known.confirmed = true;
  await h.settle();
  expect(h.store.relayStatus).toBe("ready");

  let readStatus: number | "offline" = 200;
  let readRetryAfter: string | undefined;
  let writeStatus: number | "offline" = 200;
  let writeRetryAfter: string | undefined;
  h.relay.host.request = async (path, body) => {
    h.relay.sent.push({ path, body });
    if (body !== undefined) {
      if (writeStatus === "offline") throw new TypeError("offline");
      if (writeStatus !== 200)
        return new Response("{}", {
          status: writeStatus,
          headers: writeRetryAfter ? { "retry-after": writeRetryAfter } : {},
        });
      return new Response(JSON.stringify({ outcomes: ["applied"], rows: [] }));
    }
    if (path.startsWith("/me/follows"))
      return new Response(JSON.stringify(page([], 3)));
    if (readStatus === "offline") throw new TypeError("offline");
    if (readStatus !== 200)
      return new Response("{}", {
        status: readStatus,
        headers: readRetryAfter ? { "retry-after": readRetryAfter } : {},
      });
    return new Response(
      JSON.stringify({ rows: [], totals: null, marker: "100.6" }),
    );
  };

  // Drive reads and writes into deep backoff (8 failures -> ~64-128 s wait).
  readStatus = 503;
  writeStatus = "offline";
  void h.store.sync();
  void h.store.send([
    {
      type: "mark_through",
      target: { channelId: CHANNEL },
      messageId: hex("a"),
    },
  ]);
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(15_000);
  }
  expect(h.store.relayStatus).toBe("stale");
  expect(h.store.heldCount).toBe(1);

  // API returns and socket reconnects with a 5 s spread (0.5 * 10 s).
  readStatus = 200;
  writeStatus = 200;
  h.server.wait = 0.5;
  const readsBefore = h.relay
    .reads()
    .filter((r) => r.path.startsWith("/me/activity")).length;
  const writesBefore = h.relay.writes().length;
  h.bound.reconnect();

  // Inside the 5 s reconnect spread, neither read nor write fires early.
  await vi.advanceTimersByTimeAsync(4_000);
  expect(
    h.relay.reads().filter((r) => r.path.startsWith("/me/activity")).length,
  ).toBe(readsBefore);
  expect(h.relay.writes().length).toBe(writesBefore);
  expect(h.store.relayStatus).toBe("stale");

  // Once the 5 s spread elapses (well before the ~100 s backoff), both recover.
  await vi.advanceTimersByTimeAsync(1_500);
  await h.store.whenFlushed();
  expect(h.store.relayStatus).toBe("ready");
  expect(h.store.heldCount).toBe(0);

  // A Retry-After floor (429 or 503) is never undercut by reconnect.
  readStatus = 429;
  readRetryAfter = "60";
  writeStatus = 503;
  writeRetryAfter = "60";
  await h.store.sync();
  await h.store.send([
    {
      type: "mark_through",
      target: { channelId: CHANNEL },
      messageId: hex("b"),
    },
  ]);
  expect(h.store.relayStatus).toBe("stale");
  expect(h.store.heldCount).toBe(1);

  readStatus = 200;
  readRetryAfter = undefined;
  writeStatus = 200;
  writeRetryAfter = undefined;
  const readsAtRetryAfter = h.relay
    .reads()
    .filter((r) => r.path.startsWith("/me/activity")).length;
  const writesAtRetryAfter = h.relay.writes().length;
  h.bound.reconnect();

  // Past the 5 s spread, still inside the 60 s Retry-After window: neither fires.
  await vi.advanceTimersByTimeAsync(15_000);
  expect(
    h.relay.reads().filter((r) => r.path.startsWith("/me/activity")).length,
  ).toBe(readsAtRetryAfter);
  expect(h.relay.writes().length).toBe(writesAtRetryAfter);

  // Once the 60 s Retry-After expires, both recover.
  await vi.advanceTimersByTimeAsync(46_000);
  await h.store.whenFlushed();
  expect(h.store.relayStatus).toBe("ready");
  expect(h.store.heldCount).toBe(0);

  // A read that starts and fails during the reconnect spread (with its retry
  // timer scheduled after the spread fires) must trigger a replacement read
  // rather than cancelling the retry and leaving the list stale.
  readStatus = 503;
  h.bound.reconnect();
  await vi.advanceTimersByTimeAsync(4_800);
  await h.store.sync();
  expect(h.store.relayStatus).toBe("stale");
  readStatus = 200;
  await vi.advanceTimersByTimeAsync(300);
  await h.store.whenRead();
  expect(h.store.relayStatus).toBe("ready");
});

it("leaving a channel triggers a since read that drops its row, threads, and unread and mention totals", async () => {
  const h = boundRelay(false, 1_000);
  let removed = false;
  h.relay.host.request = async (path, body) => {
    h.relay.sent.push({ path, body });
    if (path.startsWith("/me/follows"))
      return new Response(JSON.stringify(page([], 3)));
    if (!removed)
      return new Response(
        JSON.stringify({
          rows: [
            {
              kind: "channel",
              id: CHANNEL,
              channel_id: CHANNEL,
              at: 1796742805,
              preview: {
                id: hex("a"),
                pubkey: hex("6"),
                created_at: 1796742805,
              },
              unread: true,
              state: "default",
            },
            {
              kind: "thread",
              id: ROOT,
              channel_id: CHANNEL,
              root_id: ROOT,
              at: 1796742805,
              preview: {
                id: hex("b"),
                pubkey: hex("6"),
                created_at: 1796742805,
              },
              unread: true,
              state: "default",
            },
          ],
          totals: { channel: 1, dm: 0, solo: 0, thread: 1, mention: 1 },
          next: null,
          marker: "100.5",
        }),
      );
    return new Response(
      JSON.stringify({
        rows: [],
        removed: [{ kind: "channel", id: CHANNEL }],
        totals: { channel: 0, dm: 0, solo: 0, thread: 0, mention: 0 },
        next: null,
        marker: "100.6",
      }),
    );
  };

  h.channels.push({ id: CHANNEL, dm: false }, { id: DM, dm: true });
  h.known.confirmed = true;
  h.roster();
  await h.settle();
  expect(h.store.snapshot().rows.has(`channel:${CHANNEL}`)).toBe(true);
  expect(h.store.snapshot().rows.has(`thread:${ROOT}`)).toBe(true);
  expect(h.store.snapshot().totals).toEqual({
    channel: 1,
    dm: 0,
    solo: 0,
    thread: 1,
    mention: 1,
  });
  const followReadsBefore = h.reads().length;

  const activityReads = () =>
    h.relay.reads().filter(({ path }) => path.startsWith("/me/activity"));
  const before = activityReads().length;
  removed = true;
  h.channels.pop();
  h.roster();
  h.channels.pop();
  h.roster();

  // Both removals share the debounce and half the two-second spread.
  await vi.advanceTimersByTimeAsync(1_999);
  expect(activityReads()).toHaveLength(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(activityReads()).toHaveLength(before + 1);
  expect(activityReads().at(-1)?.path).toContain("since=100.5");

  expect(h.store.snapshot().rows.has(`channel:${CHANNEL}`)).toBe(false);
  expect(h.store.snapshot().rows.has(`thread:${ROOT}`)).toBe(false);
  expect(h.store.snapshot().totals).toEqual({
    channel: 0,
    dm: 0,
    solo: 0,
    thread: 0,
    mention: 0,
  });
  expect(h.reads()).toHaveLength(followReadsBefore);
});
