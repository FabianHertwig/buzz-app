import { verifiedSymbol } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelQueries, ChannelSummary } from "./contracts";
import type { RelayEvent } from "./events";
import { createReadState } from "./read-state";
import {
  newReadJournal,
  newUnreadJournal,
  readJournal,
  type ReadJournal,
} from "./read-state-storage";
import type { ThreadFollowStorage, ThreadFollows } from "./thread-follows";
import { createUnread } from "./unread";

// The incremental Inbox must equal a from-scratch rebuild for every input. A
// second owner over the same read state and roster rebuilds every channel on
// each projection. Events reach both; user actions go through the first, and
// the second follows through the shared read state and follow choices.
const viewer = "a".repeat(64),
  peer = "b".repeat(64),
  other = "c".repeat(64);
const BASE = 1_700_000_000;
let serial = 0;
function event(
  pubkey: string,
  channel: string,
  created_at: number,
  tags: string[][] = [],
  kind = 9,
): RelayEvent {
  return {
    id: (serial++).toString(16).padStart(64, "0"),
    pubkey,
    kind,
    created_at,
    content: `message ${serial}`,
    tags: [["h", channel], ...tags],
    sig: "0".repeat(128),
    [verifiedSymbol]: true,
  };
}
const replyTo = (
  author: string,
  channel: string,
  at: number,
  root: RelayEvent,
  extra: string[][] = [],
) =>
  event(author, channel, at, [
    ["e", root.id, "", "root"],
    ["e", root.id, "", "reply"],
    ...extra,
  ]);
const mention = [["p", viewer]];

const owners: ReturnType<typeof createUnread>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const initial: readonly ChannelSummary[] = [
  { id: "room", name: "Room", members: [viewer, peer] },
  { id: "side", name: "Side", members: [viewer, peer] },
  { id: "dm", name: "Peer", members: [viewer, peer], channelType: "dm" },
  { id: "solo", name: "Solo", members: [viewer, peer], channelType: "solo" },
];

async function setup(saved?: ReadJournal, loadReadsLater = false) {
  let roster = initial;
  const rosterListeners = new Set<() => void>();
  const channels: ChannelQueries = {
    list: () => ({ status: "ready" as const, channels: roster }),
    subscribeList(listener) {
      rosterListeners.add(listener);
      return () => rosterListeners.delete(listener);
    },
    window() {
      throw new Error("Unread must not inspect windows");
    },
    subscribeWindow() {
      throw new Error("Unread must not subscribe to windows");
    },
    ensureList() {},
    ensure() {},
    loadOlder() {},
  };
  let journal = saved;
  let floor = 0;
  const stored = new Map<string, RelayEvent>();
  const reader = {
    read: async (filters: readonly { ids?: readonly string[] }[]) =>
      filters.flatMap(({ ids = [] }) =>
        ids.flatMap((id) => stored.get(id) ?? []),
      ),
  };
  const reads = createReadState({
    floor: () => floor,
    viewer,
    reader,
    host: undefined,
    storage: {
      capture: async () => structuredClone(journal),
      async update(change) {
        journal = readJournal(change(journal), viewer);
        return journal;
      },
      close() {},
    },
  });
  if (!loadReadsLater) await reads.ready;
  let choices: ThreadFollows = new Map();
  const followListeners = [new Set<() => void>(), new Set<() => void>()];
  const follows = (index: number): ThreadFollowStorage => ({
    read: () => choices,
    write(next) {
      choices = new Map(next);
      for (const listener of followListeners[1 - index] ?? []) listener();
    },
    subscribe(listener) {
      followListeners[index]?.add(listener);
      return () => followListeners[index]?.delete(listener);
    },
  });
  const make = (incrementalInbox: boolean) => {
    const owner = createUnread({
      reads,
      channels,
      reader,
      viewer,
      follows: follows(incrementalInbox ? 0 : 1),
      incrementalInbox,
    });
    owners.push(owner);
    return owner;
  };
  const incremental = make(true);
  const rebuilt = make(false);
  const both = [incremental, rebuilt];
  const accept = (...batch: RelayEvent[]) => {
    for (const owner of both) owner.accept(batch);
  };
  const act = async (
    work: (owner: ReturnType<typeof createUnread>) => Promise<unknown>,
  ) => {
    await work(incremental).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const setRoster = (next: readonly ChannelSummary[]) => {
    roster = next;
    for (const listener of [...rosterListeners]) listener();
  };
  // Another window's save lands in shared storage; this one loads it with its
  // next save.
  const syncFromPeer = async (patch: (current: ReadJournal) => ReadJournal) => {
    const current = journal ?? newReadJournal();
    journal = readJournal(
      { ...patch(current), revision: current.revision + 1 },
      viewer,
    );
    await reads.learnHomes({});
  };
  const same = () => {
    const actual = incremental.capability.inbox();
    expect(actual).toEqual(rebuilt.capability.inbox());
    return actual;
  };
  const ids = () => incremental.capability.inbox().items.map((item) => item.id);
  return {
    incremental,
    rebuilt,
    accept,
    act,
    setRoster,
    same,
    ids,
    roster: () => roster,
    reads,
    stored,
    syncFromPeer,
    setRosterQuietly(next: readonly ChannelSummary[]) {
      roster = next;
    },
    setFloor(next: number) {
      floor = next;
    },
  };
}
type Harness = Awaited<ReturnType<typeof setup>>;

it("matches a rebuild through new messages, reads, unread marks, removal and membership changes", async () => {
  const h = await setup();
  const clock = vi.spyOn(Date, "now");
  let t = BASE;
  const tick = () => {
    t += 10;
    clock.mockReturnValue(t * 1000);
    return t;
  };
  tick();
  h.same();

  const hello = event(peer, "dm", tick());
  const ping = event(peer, "room", tick(), mention);
  const root = event(other, "room", tick());
  const reply = replyTo(peer, "room", tick(), root);
  const agent = event(peer, "solo", tick());
  h.accept(hello, ping, root, reply, agent);
  expect(h.same().items.length).toBeGreaterThan(2);

  // A new message in one channel, and an irrelevant one that adds no row.
  h.accept(event(peer, "dm", tick()));
  h.same();
  h.accept(event(peer, "side", tick()));
  h.same();

  // The viewer replying joins the thread, so later replies count.
  h.accept(replyTo(viewer, "room", tick(), root));
  h.accept(replyTo(other, "room", tick(), root));
  h.same();

  // Reads: a message, a channel, a Solo timeline.
  await h.act((o) => o.capability.markMessageRead("room", ping.id));
  h.same();
  await h.act((o) => o.capability.markChannelRead("dm"));
  h.same();
  await h.act((o) => o.capability.markTimelineRead("solo", [agent.id]));
  h.same();

  // Mark unread, then clear it.
  await h.act((o) =>
    o.capability.markUnreadLocal({
      kind: "message",
      channelId: "room",
      messageId: ping.id,
    }),
  );
  h.same();
  await h.act((o) =>
    o.capability.markUnreadLocal({ kind: "channel", channelId: "dm" }),
  );
  h.same();
  await h.act((o) =>
    o.capability.clearUnreadLocal({
      kind: "message",
      channelId: "room",
      messageId: ping.id,
    }),
  );
  h.same();

  // A thread follow choice changes which replies count.
  await h.act((o) => o.capability.follow("room", root.id, false));
  h.same();
  await h.act((o) => o.capability.follow("room", root.id, true));
  h.same();

  // A deletion removes a row's evidence.
  h.accept(event(peer, "dm", tick(), [["e", hello.id]], 5));
  h.same();

  // Archive, then remove the viewer from a channel, then restore both.
  const before = h.roster();
  h.setRoster(
    before.map((c) => (c.id === "room" ? { ...c, archived: true } : c)),
  );
  expect(h.ids().some((id) => id.startsWith("room:"))).toBe(false);
  h.same();
  h.setRoster(before);
  expect(h.ids().some((id) => id.startsWith("room:"))).toBe(true);
  h.same();
  h.setRoster(before.filter((c) => c.id !== "dm"));
  h.same();
  h.accept(event(peer, "room", tick(), mention));
  h.same();
  h.setRoster(before);
  h.same();
  h.setRoster(
    before.map((c) => (c.id === "dm" ? { ...c, members: [peer] } : c)),
  );
  h.same();
  h.setRoster(before);
  h.same();
});

function random(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

async function walk(h: Harness, seed: number, steps: number) {
  const next = random(seed);
  const pick = <T>(values: readonly T[]) =>
    values[Math.floor(next() * values.length)] as T;
  const clock = vi.spyOn(Date, "now");
  let t = BASE;
  const tick = () => {
    t += 1 + Math.floor(next() * 20);
    clock.mockReturnValue(t * 1000);
    return t;
  };
  const channelIds = ["room", "side", "dm", "solo"];
  const posted: RelayEvent[] = [];
  const full = h.roster();
  for (let step = 0; step < steps; step++) {
    const channel = pick(channelIds);
    const roots = posted.filter(
      (e) =>
        e.tags[0]?.[1] === channel && !e.tags.some((tag) => tag[0] === "e"),
    );
    const target = posted.length ? pick(posted) : undefined;
    const roll = next();
    if (roll < 0.3) {
      const e = event(
        pick([peer, other]),
        channel,
        tick(),
        next() < 0.3 ? mention : [],
      );
      posted.push(e);
      h.accept(e);
    } else if (roll < 0.42 && roots.length) {
      const e = replyTo(
        pick([peer, other, viewer]),
        channel,
        tick(),
        pick(roots),
        next() < 0.2 ? mention : [],
      );
      posted.push(e);
      h.accept(e);
    } else if (roll < 0.5) {
      const e = event(viewer, channel, tick());
      posted.push(e);
      h.accept(e);
    } else if (roll < 0.56 && target) {
      h.accept(
        event(
          target.pubkey,
          target.tags[0]?.[1] ?? "",
          tick(),
          [["e", target.id]],
          5,
        ),
      );
    } else if (roll < 0.64 && target) {
      const id = target.tags[0]?.[1] ?? "";
      await h.act((o) => o.capability.markMessageRead(id, target.id));
    } else if (roll < 0.7) {
      await h.act((o) => o.capability.markChannelRead(channel));
    } else if (roll < 0.76 && target) {
      const id = target.tags[0]?.[1] ?? "";
      await h.act((o) =>
        o.capability.markUnreadLocal({
          kind: "message",
          channelId: id,
          messageId: target.id,
        }),
      );
    } else if (roll < 0.8) {
      await h.act((o) =>
        o.capability.markUnreadLocal({ kind: "channel", channelId: channel }),
      );
    } else if (roll < 0.84 && target) {
      const id = target.tags[0]?.[1] ?? "";
      await h.act((o) =>
        o.capability.clearUnreadLocal({
          kind: "message",
          channelId: id,
          messageId: target.id,
        }),
      );
    } else if (roll < 0.88 && roots.length) {
      await h.act((o) =>
        o.capability.follow(channel, pick(roots).id, next() < 0.5),
      );
    } else if (roll < 0.91) {
      await h.act((o) =>
        o.capability.markTimelineRead(
          "solo",
          posted
            .filter((e) => e.tags[0]?.[1] === "solo")
            .slice(0, 2)
            .map((e) => e.id),
        ),
      );
    } else if (roll < 0.95) {
      const gone = pick(channelIds);
      h.setRoster(full.filter((c) => c.id !== gone));
    } else if (roll < 0.98) {
      const gone = pick(channelIds);
      h.setRoster(
        full.map((c) => (c.id === gone ? { ...c, archived: true } : c)),
      );
    } else h.setRoster(full);
    h.same();
  }
  return h.same();
}

it.each([1, 2, 3, 4])(
  "matches a rebuild across a random sequence of updates (seed %i)",
  async (seed) => {
    const h = await setup();
    const result = await walk(h, seed, 150);
    expect(result.items.length).toBeGreaterThan(0);
  },
  30_000,
);

it("matches a rebuild as the evidence cap evicts the oldest rows", async () => {
  const h = await setup();
  const clock = vi.spyOn(Date, "now");
  clock.mockReturnValue((BASE + 100_000) * 1000);
  let t = BASE;
  const batch = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      event(
        peer,
        i % 3 === 0 ? "dm" : i % 3 === 1 ? "room" : "side",
        t++,
        i % 5 === 0 ? mention : [],
      ),
    );
  h.accept(...batch(4000));
  h.same();
  for (let round = 0; round < 4; round++) {
    h.accept(...batch(60));
    h.same();
  }
  expect(h.same().items.length).toBeGreaterThan(0);
}, 60_000);

it("matches a rebuild when the saved read marks load after the Inbox was first read", async () => {
  const h = await setup(
    {
      ...newReadJournal(),
      state: { frontiers: { room: BASE + 1 }, overrides: {} },
    },
    true,
  );
  const read = event(peer, "room", BASE + 1, mention);
  const unread = event(peer, "room", BASE + 2, mention);
  h.accept(read, unread, event(peer, "side", BASE + 3));
  const counts = () =>
    h.incremental.capability
      .inbox()
      .items.filter((item) => item.channelId === "room")
      .map((item) => [item.messageId, item.unreadCount]);
  const listener = vi.fn();
  h.incremental.capability.subscribeInbox(listener);
  expect(counts()).toEqual([
    [unread.id, 1],
    [read.id, 1],
  ]);
  await h.reads.ready;
  await vi.waitFor(() => expect(listener).toHaveBeenCalled());
  expect(counts()).toEqual([
    [unread.id, 1],
    [read.id, 0],
  ]);
  h.same();
});

it("keeps the snapshot and untouched rows when nothing they show changed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const h = await setup();
  h.accept(event(peer, "dm", BASE + 1), event(peer, "room", BASE + 2, mention));
  const listener = vi.fn();
  h.incremental.capability.subscribeInbox(listener);
  const first = h.same();
  const dm = first.items.find((item) => item.channelId === "dm");

  h.accept(event(peer, "side", BASE + 3));
  await vi.advanceTimersByTimeAsync(300);
  expect(h.incremental.capability.inbox()).toBe(first);
  expect(listener).not.toHaveBeenCalled();

  h.accept(event(peer, "room", BASE + 4, mention));
  await vi.advanceTimersByTimeAsync(300);
  const second = h.same();
  expect(listener).toHaveBeenCalledTimes(1);
  expect(second).not.toBe(first);
  expect(second.items.find((item) => item.channelId === "dm")).toBe(dm);
});

it("matches a rebuild when the read retention floor passes cached evidence", async () => {
  const h = await setup();
  h.accept(
    event(peer, "dm", BASE + 1),
    event(peer, "dm", BASE + 2),
    event(peer, "room", BASE + 3, mention),
  );
  expect(h.same().items.find((i) => i.channelId === "dm")).toMatchObject({
    unreadCount: 2,
  });
  h.setFloor(BASE + 1);
  h.accept(event(peer, "side", BASE + 4));
  const { items } = h.same();
  expect(items.find((i) => i.channelId === "dm")).toMatchObject({
    unreadCount: 1,
  });
  h.setFloor(BASE + 5);
  h.accept(event(peer, "side", BASE + 6));
  expect(h.same().items.every((i) => i.unreadCount === 0)).toBe(true);
  h.setFloor(0);
  h.accept(event(peer, "side", BASE + 7));
  h.same();
});

const withState = (
  current: ReadJournal,
  state: Partial<ReadJournal["state"]>,
): ReadJournal => ({
  ...current,
  state: { ...current.state, ...state },
  unread: current.unread ?? newUnreadJournal(),
});

it("matches a rebuild when another window's mark unread and clear arrive", async () => {
  const h = await setup();
  vi.spyOn(Date, "now").mockReturnValue((BASE + 50) * 1000);
  const note = event(peer, "dm", BASE + 1);
  const ping = event(peer, "room", BASE + 2, mention);
  h.accept(note, ping, event(peer, "side", BASE + 3, mention));
  const row = (channelId: string) =>
    h.same().items.find((item) => item.channelId === channelId);
  expect(row("dm")).toMatchObject({ unreadCount: 1, manual: false });
  expect(row("room")).toMatchObject({ unreadCount: 1, manual: false });
  await h.syncFromPeer((current) =>
    withState(current, {
      frontiers: { dm: note.created_at, room: ping.created_at },
    }),
  );
  expect(row("dm")).toMatchObject({ unreadCount: 0, manual: false });
  expect(row("room")).toMatchObject({ unreadCount: 0, manual: false });

  const set = BASE + 50;
  await h.syncFromPeer((current) =>
    withState(current, {
      overrides: {
        dm: { set, clear: 0, baseline: note.created_at },
        room: { set, clear: 0, baseline: ping.created_at },
      },
    }),
  );
  expect(row("dm")).toMatchObject({ unreadCount: 0, manual: true });
  expect(row("room")).toMatchObject({ unreadCount: 0, manual: false });

  await h.syncFromPeer((current) =>
    withState(current, {
      overrides: {
        dm: { set, clear: set + 1, baseline: note.created_at },
        room: { set, clear: set + 1, baseline: ping.created_at },
      },
    }),
  );
  expect(row("dm")).toMatchObject({ unreadCount: 0, manual: false });
  expect(row("room")).toMatchObject({ unreadCount: 0, manual: false });
});

it("matches a rebuild when another window reads a thread whose root is gone", async () => {
  const h = await setup();
  const root = event(other, "room", BASE + 1);
  const reply = replyTo(peer, "room", BASE + 2, root, mention);
  h.accept(root, reply);
  h.accept(event(other, "room", BASE + 3, [["e", root.id]], 5));
  const row = () => h.same().items.find((item) => item.channelId === "room");
  expect(row()).toMatchObject({ rootId: root.id, unreadCount: 1 });

  await h.syncFromPeer((current) =>
    withState(current, {
      frontiers: {
        ...current.state.frontiers,
        [`thread:${root.id}`]: BASE + 2,
      },
    }),
  );
  expect(row()?.unreadCount).toBe(0);
});

it("matches a rebuild when a fetched root is deleted by another window", async () => {
  const h = await setup();
  const root = event(viewer, "room", BASE + 1);
  h.stored.set(root.id, root);
  const reply = replyTo(peer, "room", BASE + 2, root, mention);
  h.accept(reply);
  expect(h.ids()).toContain(`room:${reply.id}`);
  h.same();
  await vi.waitFor(() => expect(h.ids()).toContain(`room:${root.id}`));
  h.same();

  // The deletion names a message this session holds only as a fetched root,
  // so nothing in the Room changes until another channel's update.
  h.accept(event(viewer, "room", BASE + 3, [["e", root.id]], 5));
  h.accept(event(peer, "dm", BASE + 4));
  expect(h.same().items.map((item) => item.id)).toContain(`room:${reply.id}`);
});

it("matches a rebuild when a channel's type changes before its notification", async () => {
  const h = await setup();
  h.accept(
    event(peer, "side", BASE + 1),
    event(peer, "room", BASE + 2, mention),
  );
  expect(h.same().items.some((item) => item.channelId === "side")).toBe(false);

  h.setRosterQuietly(
    h.roster().map((c) => (c.id === "side" ? { ...c, channelType: "dm" } : c)),
  );
  h.accept(event(peer, "room", BASE + 3, mention));
  expect(h.same().items.some((item) => item.channelId === "side")).toBe(true);
});

it("matches a rebuild when another window drops a mark unread, and for prototype-named channels", async () => {
  const h = await setup();
  const clock = vi.spyOn(Date, "now");
  clock.mockReturnValue((BASE + 50) * 1000);
  const names = ["toString", "constructor"];
  h.setRoster([
    ...h.roster(),
    ...names.map((id) => ({
      id,
      name: id,
      channelType: "dm" as const,
      members: [viewer, peer],
    })),
  ]);
  const read = event(peer, "dm", BASE + 1);
  const notes = names.map((id) => event(peer, id, BASE + 1));
  h.accept(read, ...notes);
  const at = BASE + 1;
  const manual = () =>
    h
      .same()
      .items.map((item) => [item.channelId, item.manual] as const)
      .sort(([a], [b]) => a.localeCompare(b));
  const marked = Object.fromEntries(
    ["dm", ...names].map((id) => [
      id,
      { set: BASE + 50, clear: 0, baseline: at },
    ]),
  );
  await h.syncFromPeer((current) =>
    withState(current, {
      frontiers: Object.fromEntries(["dm", ...names].map((id) => [id, at])),
      overrides: marked,
    }),
  );
  expect(manual()).toEqual([
    ["constructor", true],
    ["dm", true],
    ["toString", true],
  ]);

  await h.syncFromPeer((current) => withState(current, { overrides: {} }));
  expect(manual()).toEqual([
    ["constructor", false],
    ["dm", false],
    ["toString", false],
  ]);

  await h.syncFromPeer((current) => withState(current, { overrides: marked }));
  expect(manual()).toEqual([
    ["constructor", true],
    ["dm", true],
    ["toString", true],
  ]);
  clock.mockReturnValue((BASE + 50 + 30 * 24 * 3600 + 700) * 1000);
  await h.reads.upkeep();
  expect(manual()).toEqual([
    ["constructor", false],
    ["dm", false],
    ["toString", false],
  ]);
});

it("matches a rebuild when another window reads a Solo timeline", async () => {
  const h = await setup();
  h.accept(event(peer, "solo", BASE + 1));
  const unread = () =>
    h.same().items.find((item) => item.channelId === "solo")?.unreadCount;
  expect(unread()).toBe(1);
  await h.syncFromPeer((current) =>
    withState(current, {
      frontiers: { ...current.state.frontiers, "activity:solo": BASE + 1 },
    }),
  );
  expect(unread()).toBe(0);
});

it("matches a rebuild when another owner unfollows an automatic follow", async () => {
  const h = await setup();
  const root = event(other, "room", BASE + 1);
  h.accept(root, replyTo(viewer, "room", BASE + 2, root));
  h.accept(replyTo(peer, "room", BASE + 3, root));
  const rows = () =>
    h.same().items.filter((item) => item.channelId === "room").length;
  expect(rows()).toBe(1);
  await h.rebuilt.capability.follow("room", root.id, false);
  expect(rows()).toBe(0);
});

it.each([3600, 3800, 3950])(
  "keeps a large page's newest mentions when %i newer messages are held",
  async (held) => {
    const h = await setup();
    h.accept(
      ...Array.from({ length: held }, (_, i) =>
        event(peer, "room", BASE + 1000 + i),
      ),
    );
    const page = Array.from({ length: 500 }, (_, i) =>
      event(peer, "room", BASE + 500 - i, mention),
    );
    h.accept(...page);
    const shown = new Set(h.same().items.map((item) => item.messageId));
    expect(page.slice(0, 50).filter(({ id }) => !shown.has(id))).toEqual([]);
  },
);

it.each(["newest", "oldest"])(
  "keeps a page whose %s mentions were already held",
  async (end) => {
    const h = await setup();
    const page = Array.from({ length: 500 }, (_, i) =>
      event(peer, "room", BASE + i, mention),
    );
    h.accept(
      ...(end === "newest" ? page.slice(-50) : page.slice(0, 50)),
      ...Array.from({ length: 3850 }, (_, i) =>
        event(peer, "room", BASE + 1000 + i),
      ),
    );
    h.accept(...page);
    const shown = new Set(h.same().items.map((item) => item.messageId));
    expect(page.filter(({ id }) => !shown.has(id))).toEqual([]);
  },
);

it("keeps the edits and deletions of a page's held rows", async () => {
  const h = await setup();
  const page = Array.from({ length: 500 }, (_, i) =>
    event(peer, "room", BASE + i, mention),
  );
  const [gone, edited, restored] = page.slice(-3) as [
    RelayEvent,
    RelayEvent,
    RelayEvent,
  ];
  // The deletions also name a message older than the page.
  const old = event(peer, "room", BASE - 1);
  // Made first and at the same time, so it sorts before the edit it deletes.
  const undo = event(peer, "room", BASE + 602, [], 5);
  const undone = event(peer, "room", BASE + 602, [["e", restored.id]], 40003);
  undo.tags.push(["e", undone.id], ["e", old.id]);
  const edit = event(peer, "room", BASE + 600, [["e", edited.id]], 40003);
  h.accept(
    old,
    gone,
    edited,
    restored,
    undo,
    undone,
    event(
      peer,
      "room",
      BASE + 601,
      [
        ["e", gone.id],
        ["e", old.id],
      ],
      5,
    ),
    edit,
    ...Array.from({ length: 3850 }, (_, i) =>
      event(peer, "room", BASE + 1000 + i),
    ),
  );
  h.accept(...page);
  const { items } = h.same();
  expect(items.some((item) => item.messageId === gone.id)).toBe(false);
  expect(items.find((item) => item.messageId === edited.id)).toMatchObject({
    preview: edit.content,
  });
  expect(items.find((item) => item.messageId === restored.id)).toMatchObject({
    preview: restored.content,
  });
});

it("makes no room for messages it will not keep", async () => {
  const h = await setup();
  const held = Array.from({ length: 3900 }, (_, i) =>
    event(peer, "room", BASE + i, mention),
  );
  h.accept(...held);
  const incoming = event(peer, "room", BASE + 5000, mention);
  h.accept(
    incoming,
    // Repeats, and a public channel the viewer can read but has not joined.
    ...held.slice(0, 250),
    ...Array.from({ length: 250 }, (_, i) =>
      event(other, "public", BASE + 5001 + i),
    ),
  );
  const shown = new Set(h.same().items.map((item) => item.messageId));
  expect([...held, incoming].filter(({ id }) => !shown.has(id))).toEqual([]);
});

it("keeps Inbox deferral and unaffected channels intact during steady-state 4096-event eviction", async () => {
  vi.useFakeTimers();
  const h = await setup();
  const sideMessage = event(peer, "side", BASE + 1, mention);
  h.accept(sideMessage);

  const initialInbox = h.same();
  const initialSideItem = initialInbox.items.find(
    (item) => item.channelId === "side",
  );
  expect(initialSideItem).toBeDefined();

  let inboxNotifications = 0;
  const stopInbox = h.incremental.capability.subscribeInbox(() => {
    inboxNotifications++;
  });

  const filler: RelayEvent[] = [];
  for (let index = 0; index < 4095; index++) {
    filler.push(event(peer, "room", BASE + 10 + index));
  }
  h.accept(...filler);
  h.incremental.capability.inbox();
  inboxNotifications = 0;

  const evictionTrigger = event(peer, "room", BASE + 5000, mention);
  h.accept(evictionTrigger);
  expect(inboxNotifications).toBe(0);

  vi.advanceTimersByTime(250);
  expect(inboxNotifications).toBe(1);

  const afterEviction = h.same();
  const afterSideItem = afterEviction.items.find(
    (item) => item.channelId === "side",
  );
  expect(afterSideItem).toBe(initialSideItem);
  stopInbox();
});

it("preserves unaffected channels when another channel receives an edit or deletion", async () => {
  const h = await setup();
  const roomMessage = event(peer, "room", BASE + 1, mention);
  const sideMessage = event(peer, "side", BASE + 2, mention);
  h.accept(roomMessage, sideMessage);

  const before = h.same();
  const sideBefore = before.items.find((item) => item.channelId === "side");
  expect(sideBefore).toBeDefined();

  const edited = event(
    peer,
    "room",
    BASE + 3,
    [["e", roomMessage.id], ...mention],
    40003,
  );
  h.accept(edited);
  const afterEdit = h.same();
  expect(afterEdit.items.find((item) => item.channelId === "side")).toBe(
    sideBefore,
  );

  const removed = event(peer, "room", BASE + 4, [["e", roomMessage.id]], 5);
  h.accept(removed);
  const afterDelete = h.same();
  expect(afterDelete.items.find((item) => item.channelId === "side")).toBe(
    sideBefore,
  );
  expect(
    afterDelete.items.find((item) => item.channelId === "room"),
  ).toBeUndefined();
});

it("applies an owner's edit to an agent message once the agent's profile loads", async () => {
  const loadedOwners = new Map<string, string>();
  const profileListeners = new Set<() => void>();
  const channels: ChannelQueries = {
    list: () => ({ status: "ready" as const, channels: initial }),
    subscribeList: () => () => {},
    window() {
      throw new Error("Unread must not inspect windows");
    },
    subscribeWindow() {
      throw new Error("Unread must not subscribe to windows");
    },
    ensureList() {},
    ensure() {},
    loadOlder() {},
  };
  const reads = createReadState({
    floor: () => 0,
    viewer,
    reader: { read: async () => [] },
    host: undefined,
    storage: {
      capture: async () => undefined,
      update: async (change) => readJournal(change(undefined), viewer),
      close() {},
    },
  });
  await reads.ready;
  const unread = createUnread({
    channels,
    reads,
    reader: { read: async () => [] },
    viewer,
    profiles: {
      snapshot: () => new Map(),
      subscribe(listener) {
        profileListeners.add(listener);
        return () => profileListeners.delete(listener);
      },
      ensure: async (pubkeys) => {
        if (pubkeys.includes(other)) loadedOwners.set(other, peer);
        for (const listener of profileListeners) listener();
      },
      owner: (pubkey) => loadedOwners.get(pubkey),
    },
  });
  owners.push(unread);

  const root = event(viewer, "room", BASE);
  const original = replyTo(other, "room", BASE + 1, root, mention);
  unread.accept([root, original]);
  const preview = () => unread.capability.activity("room").items?.[0]?.preview;
  expect(preview()).toBe(original.content);

  const editByOwner = {
    ...event(peer, "room", BASE + 2, [["e", original.id]], 40003),
    content: "edited by owner",
  };
  unread.accept([editByOwner]);
  await vi.waitFor(() => expect(preview()).toBe("edited by owner"));
});

it("invalidates cached Inbox channels when lookup or witness cap eviction drops another channel's lookup", async () => {
  const h = await setup();
  const sideRoot = event(viewer, "side", BASE + 1);
  h.stored.set(sideRoot.id, sideRoot);
  const sideReply = replyTo(peer, "side", BASE + 2, sideRoot);
  h.accept(sideReply);

  const flushLookups = async () => {
    for (let step = 0; step < 300; step++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };

  h.incremental.capability.inbox();
  h.rebuilt.capability.inbox();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const before = h.same();
  expect(before.items.some((item) => item.channelId === "side")).toBe(true);

  const batch: RelayEvent[] = [];
  for (let index = 0; index < 4096; index++) {
    const roomRoot = event(peer, "room", BASE + 100 + index);
    h.stored.set(roomRoot.id, roomRoot);
    batch.push(replyTo(peer, "room", BASE + 5000 + index, roomRoot));
  }
  for (let offset = 0; offset < batch.length; offset += 256) {
    h.accept(...batch.slice(offset, offset + 256));
    h.incremental.capability.inbox();
    h.rebuilt.capability.inbox();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await flushLookups();

  const after = h.same();
  expect(after.items.some((item) => item.channelId === "side")).toBe(false);
});
