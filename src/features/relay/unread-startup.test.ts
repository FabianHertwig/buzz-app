import { afterEach, assert, expect, it, vi } from "vitest";
import type { ReadFilter, RelayEvent } from "./events";
import type { LiveCallbacks } from "./live";
import { createRelaySession, UNREAD_BACKSTOP_INTERVAL } from "./session";
import {
  newReadJournal,
  readJournal,
  type ReadJournal,
} from "./read-state-storage";
import { keypair, message, metadata, roster, signed } from "./testing";

const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});
function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function setup(count = 1, snapshot = false, initial?: ReadJournal) {
  const viewer = keypair(),
    relay = keypair(),
    peer = keypair();
  let journal = initial;
  let receive: (events: readonly RelayEvent[]) => void = () => {};
  let live: LiveCallbacks | undefined;
  const marker = deferred(),
    profile = deferred();
  let holdMarker = false,
    holdProfile = false;
  const row = message(peer, "other", "unread evidence", 11);
  const trace: { kind: number | undefined; ms: number }[] = [];
  const started = performance.now();
  const profileSignals: (AbortSignal | undefined)[] = [];
  const query = vi.fn(
    async (filters: readonly ReadFilter[], signal?: AbortSignal) => {
      const kind = filters[0]?.kinds?.includes(9) ? 9 : filters[0]?.kinds?.[0];
      trace.push({ kind, ms: performance.now() - started });
      if (kind === 0) profileSignals.push(signal);
      const wait =
        kind === 0 && holdProfile
          ? profile.promise
          : kind === 30078 && holdMarker
            ? marker.promise
            : undefined;
      if (wait)
        await Promise.race([
          wait,
          new Promise<never>((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        ]);
      return kind === 9 ? [row] : [];
    },
  );
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      query,
      media: () => undefined,
      readState: {
        decode: async () => [],
        ...(snapshot ? { communityId: "test-community" } : {}),
      },
      ...(snapshot
        ? {
            readStateSnapshot: (signal: AbortSignal) =>
              query(
                [{ kinds: [30078], authors: [viewer.pubkey], limit: 500 }],
                signal,
              ),
          }
        : {}),
      subscribe(callbacks) {
        live = callbacks;
        receive = callbacks.receive;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      readStateStorage: {
        capture: async () => structuredClone(journal),
        async update(change) {
          journal = readJournal(change(journal), viewer.pubkey);
          return journal;
        },
        close() {},
      },
    },
  );
  owners.push(owner);
  const ids = Array.from({ length: count }, (_, i) =>
    i === 0 ? "other" : `room-${i}`,
  );
  receive(
    ids.flatMap((id) => [
      roster(relay, id, [viewer.pubkey], 10),
      metadata(relay, id, id, 10),
    ]),
  );
  return {
    ...owner,
    viewer,
    relay,
    peer,
    row,
    query,
    trace,
    profileSignals,
    ids,
    receive,
    reconnect() {
      assert(live);
      live.state({ status: "connected", routes: [] });
      live.state({ status: "retrying", routes: [] });
      live.state({ status: "connected", routes: [] });
      live.established();
    },
    /** A reconnect whose membership replay was continuous. */
    reconnectCovered() {
      assert(live);
      live.state({ status: "retrying", routes: [] });
      live.state({ status: "connected", routes: [] });
      live.established(undefined, { route: "membership", continuous: true });
    },
    /** The live recovery tick, once a minute on a healthy connection. */
    recover() {
      assert(live);
      live.recover?.();
    },
    holdProfile() {
      holdProfile = true;
      return profile.release;
    },
    holdMarker() {
      holdMarker = true;
      return marker.release;
    },
    snapshot: () =>
      owner.session.unread.snapshot({ kind: "channel", channelId: "other" }),
  };
}

it("updates the open Inbox and badge when the saved frontier first loads", async () => {
  const h = setup(1, false, {
    ...newReadJournal(),
    state: { frontiers: { other: 11 }, overrides: {} },
  });
  const mention = (time: number) =>
    message(h.peer, "other", "Mention", time, [["p", h.viewer.pubkey]]);
  const read = mention(11);
  const unread = mention(12);
  h.receive([read, unread]);

  const feed = h.session.unread;
  const counts = () =>
    feed
      .inbox()
      .items.map(({ messageId, unreadCount }) => [messageId, unreadCount]);
  const updates: ReturnType<typeof counts>[] = [];
  const badge: (number | null)[] = [];
  const stopInbox = feed.subscribeInbox(() => updates.push(counts()));
  const stopBadge = feed.subscribe(
    { kind: "channel", channelId: "other" },
    () => badge.push(h.snapshot().observedCount),
  );
  try {
    expect(counts()).toEqual([
      [unread.id, 1],
      [read.id, 1],
    ]);
    expect(h.snapshot().observedCount).toBe(2);
    await expect
      .poll(() => updates.at(-1))
      .toEqual([
        [unread.id, 1],
        [read.id, 0],
      ]);
    expect(badge.at(-1)).toBe(1);
  } finally {
    stopInbox();
    stopBadge();
  }
});

it("initial unread markers and evidence bypass held optional profiles without cancelling them", async () => {
  const h = setup();
  const release = h.holdProfile();
  let profileFinished = false;
  const profiles = h.session.profiles
    .ensure([h.peer.pubkey], "background")
    .finally(() => {
      profileFinished = true;
    });
  try {
    await h.session.unread.ensure();
    expect(h.trace.map(({ kind }) => kind)).toEqual([0, 30078, 9, 40003]);
    expect(profileFinished).toBe(false);
    expect(h.profileSignals).toHaveLength(1);
    expect(h.profileSignals[0]?.aborted).toBe(false);
    expect(h.snapshot().observedCount).toBe(1);
  } finally {
    release();
    await profiles;
  }
}, 15000);

it("evidence gets its own deadline after a failed marker read; marker errors stay visible", async () => {
  const h = setup();
  // Control the caller deadline directly instead of coupling this test to
  // Node's native timeout clock or the reader's separate job timer.
  const deadlines: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  const release = h.holdMarker();
  try {
    const done = h.session.unread.ensure();
    await vi.waitFor(() =>
      expect(h.trace.map(({ kind }) => kind)).toEqual([30078]),
    );
    expect(deadlines).toHaveLength(1);
    const marker = deadlines[0];
    assert(marker);
    marker.abort(new DOMException("Marker deadline expired", "TimeoutError"));
    await done;
    expect(deadlines).toHaveLength(3);
    expect(deadlines[1]?.signal.aborted).toBe(false);
    expect(h.trace.map(({ kind }) => kind)).toEqual([30078, 9, 40003]);
    expect(h.snapshot()).toMatchObject({
      observedCount: 1,
      freshness: "observed",
    });
    expect(h.session.unread.sync()).toMatchObject({
      status: "error",
      completeness: "unknown",
    });
  } finally {
    timeout.mockRestore();
    release();
  }
  await h.session.unread.refresh();
  expect(h.session.unread.sync().status).toBe("reconciled");
});

it.each([false, true])(
  "finishes read-state retry across a roster change (snapshot: %s)",
  async (snapshot) => {
    const h = setup(1, snapshot);
    await h.session.unread.ensure();
    const release = h.holdMarker();
    const before = h.trace.length;
    const retry = h.session.unread.retrySync();
    try {
      await vi.waitFor(() =>
        expect(h.trace.slice(before).map(({ kind }) => kind)).toEqual([30078]),
      );
      h.receive([roster(h.relay, "other", [], 20)]);
      expect(h.session.channels.get?.("other")).toBeUndefined();
    } finally {
      release();
      await retry;
    }
    expect(h.session.unread.sync()).toMatchObject({
      status: "reconciled",
      error: undefined,
    });
  },
);

it("queries all 278 membership IDs with sequential relay-legal batches and publishes each batch", async () => {
  const h = setup(278);
  const batches: string[][] = [];
  const first = message(h.peer, "other", "first", 11);
  const second = message(h.peer, "room-128", "second", 12);
  const last = message(h.peer, "room-277", "last", 13);
  const observed: (number | null)[] = [];
  h.session.unread.subscribe({ kind: "channel", channelId: "other" }, () => {
    observed.push(h.snapshot().observedCount);
  });
  h.query.mockImplementation(async (filters) => {
    const filter = filters[0];
    if (!filter?.kinds?.includes(9)) return [];
    const ids = filter["#h"] ?? [];
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThanOrEqual(128);
    expect(filter.limit).toBe(500);
    batches.push([...ids]);
    if (batches.length > 1) expect(h.snapshot().observedCount).toBe(1);
    return [first, second, last].filter((event) =>
      ids.includes(event.tags[0]?.[1] ?? ""),
    );
  });
  await h.session.unread.ensure();
  expect(batches.map((batch) => batch.length)).toEqual([128, 128, 22]);
  expect(batches.flat().sort()).toEqual([...h.ids].sort());
  expect(observed).toContain(1);
  expect(
    h.session.unread.snapshot({ kind: "channel", channelId: "room-277" })
      .observedCount,
  ).toBe(1);
  expect(h.session.channels.window("room-277").rows).toEqual([]);
});

it("a full early batch does not starve later channels, and later failure retains evidence until explicit retry", async () => {
  const h = setup(129);
  const rows = Array.from({ length: 500 }, (_, i) =>
    message(h.peer, "other", `busy ${i}`, 11 + i),
  );
  let fail = true;
  const batches: string[][] = [];
  const editReads: number[] = [];
  h.query.mockImplementation(async (filters) => {
    const filter = filters[0];
    if (filter?.kinds?.includes(40003))
      editReads.push(filter["#e"]?.length ?? 0);
    if (!filter?.kinds?.includes(9)) return [];
    const ids = filter["#h"] ?? [];
    batches.push([...ids]);
    if (ids.includes("other")) return rows;
    if (fail) throw new Error("Later chunk unavailable");
    assert(ids[0]);
    return [message(h.peer, ids[0], "quiet", 11)];
  });
  await h.session.unread.ensure();
  expect(batches).toHaveLength(2);
  expect(h.snapshot()).toMatchObject({
    observedCount: 500,
    freshness: "stale",
    error: "Later chunk unavailable",
  });
  await h.session.unread.ensure();
  expect(batches).toHaveLength(2); // No automatic retry loop.
  expect(editReads).toEqual([]);
  fail = false;
  await h.session.unread.refresh();
  expect(batches).toHaveLength(4);
  // The first, failed pass added the 500 rows; their edits waited for this one.
  await vi.waitFor(() => expect(editReads[0]).toBe(500));
  expect(h.snapshot()).toMatchObject({
    observedCount: 500,
    freshness: "observed",
  });
  expect(h.snapshot().error).toBeUndefined();
  const quiet = batches[1]?.[0];
  assert(quiet);
  expect(
    h.session.unread.snapshot({ kind: "channel", channelId: quiet })
      .observedCount,
  ).toBe(1);
});

function conversationRelay(h: ReturnType<typeof setup>) {
  // A relay whose channel sample holds only the 500 newest rows, so older
  // conversation membership is reachable only by parent lookup.
  const store: RelayEvent[] = [];
  const lookups: ReadFilter[][] = [];
  let fail = false;
  const tagged = (event: RelayEvent, ids: readonly string[]) =>
    event.tags.some(
      ([name, value]) => name === "e" && ids.includes(value ?? ""),
    );
  h.query.mockImplementation(async (filters) => {
    if (!filters[0]?.kinds?.includes(9)) return [];
    if (filters[0].ids || filters[0].authors) {
      lookups.push([...filters]);
      if (fail) throw new Error("lookup failed");
    }
    return filters.flatMap((filter) =>
      [...store]
        .filter(
          (event) =>
            (!filter["#h"] ||
              event.tags.some(
                ([name, value]) =>
                  name === "h" && filter["#h"]?.includes(value ?? ""),
              )) &&
            (!filter.ids || filter.ids.includes(event.id)) &&
            (!filter.authors || filter.authors.includes(event.pubkey)) &&
            (filter.until === undefined || event.created_at <= filter.until) &&
            (!filter["#e"] || tagged(event, filter["#e"])),
        )
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, filter.limit),
    );
  });
  const asked = () =>
    lookups.flatMap((filters) =>
      filters.flatMap((filter) => (filter.authors ? (filter["#e"] ?? []) : [])),
    );
  const fetched = () =>
    lookups.flatMap((filters) => filters.flatMap((filter) => filter.ids ?? []));
  return {
    store,
    lookups,
    asked,
    fetched,
    fail(value: boolean) {
      fail = value;
    },
  };
}
const reply = (
  author: ReturnType<typeof keypair>,
  content: string,
  time: number,
  root: RelayEvent,
  parent: RelayEvent,
  channel = "other",
) =>
  message(author, channel, content, time, [
    ...(root === parent ? [] : [["e", root.id, "", "root"]]),
    ["e", parent.id, "", "reply"],
  ]);
const busy = (h: ReturnType<typeof setup>, count: number) =>
  Array.from({ length: count }, (_, i) =>
    message(h.peer, "other", `busy ${i}`, 100 + i),
  );

it("looks up conversation membership that falls outside the sampled window", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const mine = message(h.viewer, "other", "my old post", 10);
  const agentRoot = message(h.peer, "other", "agent post", 11);
  const myOldReply = reply(h.viewer, "my old reply", 12, agentRoot, agentRoot);
  const answer = reply(h.peer, "answer to me", 700, mine, mine);
  const sibling = reply(h.peer, "same level as me", 701, agentRoot, agentRoot);
  const nested = reply(h.peer, "nested, not mine", 702, agentRoot, sibling);
  const underAnswer = reply(
    h.peer,
    "nested under the answer",
    703,
    mine,
    answer,
  );
  // 500 newer rows fill the channel sample and push out every older message.
  relay.store.push(
    mine,
    agentRoot,
    myOldReply,
    answer,
    sibling,
    nested,
    underAnswer,
    ...busy(h, 496),
  );
  await h.session.unread.ensure();
  const attention = (id: string) => h.session.unread.attention("other", id);
  // Before membership arrives, undecided replies stay quiet and pending.
  expect(attention(answer.id)).toMatchObject({
    status: "unknown",
    pending: true,
    unread: false,
  });
  expect(h.snapshot().observedCount).toBe(496);
  await vi.waitFor(() =>
    expect(attention(answer.id)).toMatchObject({
      status: "eligible",
      category: "thread",
      rootId: mine.id,
      unread: true,
    }),
  );
  await vi.waitFor(() =>
    expect(attention(sibling.id)).toMatchObject({
      category: "thread",
      unread: true,
    }),
  );
  // The viewer's thread membership covers every reply under its root.
  for (const item of [nested, underAnswer])
    await vi.waitFor(() =>
      expect(attention(item.id)).toMatchObject({
        category: "thread",
        unread: true,
      }),
    );
  // Fetched parents are structure only: the badge gains the four replies in
  // the viewer's threads, not the fetched old posts.
  expect(h.snapshot()).toMatchObject({ observedCount: 500, attentionCount: 4 });
  // Each undecided parent is asked once, scoped to its channel: by ID when
  // missing, and for the viewer's replies to it.
  expect(relay.asked().sort()).toEqual(
    [mine.id, agentRoot.id, sibling.id, answer.id].sort(),
  );
  expect(relay.fetched().sort()).toEqual([mine.id, agentRoot.id].sort());
  for (const filters of relay.lookups)
    for (const filter of filters)
      expect(filter).toMatchObject(
        filter.ids
          ? { include_aux: true, limit: filter.ids.length }
          : {
              authors: [h.viewer.pubkey],
              "#h": ["other"],
              include_aux: true,
              limit: 500,
            },
      );
  const count = relay.lookups.length;
  // Decided parents are not asked again; fetched parents start no lookup.
  h.session.unread.snapshot({ kind: "channel", channelId: "other" });
  h.session.unread.activity("other");
  await Promise.resolve();
  expect(relay.lookups).toHaveLength(count);
});

it("a reply whose parent and root are both outside the window still groups as the viewer's thread", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const root = message(h.peer, "other", "old root", 10);
  const mine = reply(h.viewer, "my old nested reply", 11, root, root);
  const answer = reply(h.peer, "agent answers me", 700, root, mine);
  relay.store.push(root, mine, answer, ...busy(h, 499));
  await h.session.unread.ensure();
  h.snapshot();
  const attention = () => h.session.unread.attention("other", answer.id);
  await vi.waitFor(() =>
    expect(attention()).toMatchObject({
      status: "eligible",
      category: "thread",
      rootId: root.id,
      unread: true,
    }),
  );
  // The parent and the root are fetched together; neither recurses.
  expect(relay.fetched().sort()).toEqual([mine.id, root.id].sort());
  expect(h.snapshot()).toMatchObject({ observedCount: 500, attentionCount: 1 });
  expect(
    h.session.unread.snapshot({
      kind: "thread",
      channelId: "other",
      rootId: root.id,
    }).observedCount,
  ).toBe(1);
  expect(h.session.unread.activity("other").items).toMatchObject([
    { rootId: root.id, latestMessageId: answer.id },
  ]);
});

it("a full page of replies under one parent cannot hide the viewer's reply to another", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const busyRoot = message(h.peer, "other", "busy root", 10);
  const quietRoot = message(h.peer, "other", "quiet root", 11);
  const mineQuiet = reply(h.viewer, "my one reply", 12, quietRoot, quietRoot);
  const busyParent = reply(h.peer, "busy parent", 13, busyRoot, busyRoot);
  // 500 newer replies of the viewer deep under busyRoot match `#e` by root tag.
  const deep = Array.from({ length: 500 }, (_, i) =>
    reply(h.viewer, `deep ${i}`, 20 + i, busyRoot, busyParent),
  );
  const answer = reply(h.peer, "same level as me", 700, quietRoot, quietRoot);
  const peerUnderBusy = reply(
    h.peer,
    "under busy root",
    701,
    busyRoot,
    busyRoot,
  );
  relay.store.push(busyRoot, quietRoot, mineQuiet, busyParent, ...deep);
  relay.store.push(answer, peerUnderBusy, ...busy(h, 498));
  await h.session.unread.ensure();
  h.snapshot();
  await vi.waitFor(() =>
    expect(h.session.unread.attention("other", answer.id)).toMatchObject({
      category: "thread",
      unread: true,
    }),
  );
  // The viewer's deep replies make busyRoot's whole thread the viewer's.
  expect(h.session.unread.attention("other", peerUnderBusy.id)).toMatchObject({
    category: "thread",
    unread: true,
  });
  expect(h.session.unread.attention("other", peerUnderBusy.id).pending).toBe(
    undefined,
  );
});

it("a busy root's deep replies of the viewer decide its thread in one page", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const root = message(h.peer, "other", "busy root", 10);
  const mine = reply(h.viewer, "my direct reply", 12, root, root);
  const nestedParent = reply(h.peer, "nested parent", 13, root, root);
  // 500 newer replies of the viewer, nested deeper, match `#e` by root tag.
  const deep = Array.from({ length: 500 }, (_, i) =>
    reply(h.viewer, `deep ${i}`, 20 + i, root, nestedParent),
  );
  const answer = reply(h.peer, "same level as me", 2000, root, root);
  relay.store.push(root, mine, nestedParent, ...deep, answer);
  relay.store.push(
    ...Array.from({ length: 499 }, (_, i) =>
      message(h.peer, "other", `busy ${i}`, 1000 + i),
    ),
  );
  await h.session.unread.ensure();
  h.snapshot();
  await vi.waitFor(() =>
    expect(h.session.unread.attention("other", answer.id)).toMatchObject({
      category: "thread",
      unread: true,
    }),
  );
  const pages = relay.lookups
    .flat()
    .filter((filter) => filter.authors && filter["#e"]?.includes(root.id));
  // Any reply of the viewer under the root makes the whole thread the
  // viewer's, so the first full page already decides it.
  expect(pages.map((filter) => filter.until)).toEqual([undefined]);
});

it("a reply to the viewer's message in another channel is not the viewer's conversation", async () => {
  const h = setup(2);
  const relay = conversationRelay(h);
  const mine = message(h.viewer, "room-1", "my post elsewhere", 10);
  const forged = reply(h.peer, "claims my parent", 700, mine, mine);
  relay.store.push(mine, forged, ...busy(h, 499));
  await h.session.unread.ensure();
  h.snapshot();
  await vi.waitFor(() =>
    expect(
      h.session.unread.attention("other", forged.id).pending,
    ).toBeUndefined(),
  );
  const forgedAttention = h.session.unread.attention("other", forged.id);
  expect(forgedAttention).toMatchObject({ unread: false });
  expect(forgedAttention.category).toBeUndefined();
});

it("a deleted reply of the viewer does not join its parent", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const agentRoot = message(h.peer, "other", "agent post", 10);
  const mine = reply(h.viewer, "my old reply", 11, agentRoot, agentRoot);
  const removal = signed(h.viewer, {
    kind: 5,
    content: "",
    created_at: 12,
    tags: [
      ["e", mine.id],
      ["h", "other"],
    ],
  });
  const sibling = reply(h.peer, "same level", 700, agentRoot, agentRoot);
  relay.store.push(agentRoot, mine, removal, sibling, ...busy(h, 499));
  // The fixture relay returns the deletion with include_aux lookups.
  const base = h.query.getMockImplementation();
  h.query.mockImplementation(async (filters, signal) => {
    const rows = (await base?.(filters, signal)) ?? [];
    return filters[0]?.authors && filters[0].include_aux
      ? [...rows, removal]
      : rows;
  });
  await h.session.unread.ensure();
  h.snapshot();
  await vi.waitFor(() =>
    expect(
      h.session.unread.attention("other", sibling.id).pending,
    ).toBeUndefined(),
  );
  expect(h.session.unread.attention("other", sibling.id).unread).toBe(false);
});

it("deleting the viewer's reply after a completed lookup ends the membership", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const agentRoot = message(h.peer, "other", "agent post", 10);
  const mine = reply(h.viewer, "my old reply", 11, agentRoot, agentRoot);
  const sibling = reply(h.peer, "same level", 700, agentRoot, agentRoot);
  relay.store.push(agentRoot, mine, sibling, ...busy(h, 499));
  await h.session.unread.ensure();
  h.snapshot();
  const attention = () => h.session.unread.attention("other", sibling.id);
  await vi.waitFor(() =>
    expect(attention()).toMatchObject({ category: "thread", unread: true }),
  );
  const count = relay.lookups.length;
  // Another client deletes the old reply. This client never loaded it, so
  // the deletion must still pass the session's target-visibility check.
  expect(h.session.channels.window("other").rows).toEqual([]);
  h.receive([
    signed(h.viewer, {
      kind: 5,
      content: "",
      created_at: 800,
      tags: [
        ["h", "other"],
        ["e", mine.id],
      ],
    }),
  ]);
  expect(attention()).toMatchObject({ status: "ineligible", unread: false });
  expect(attention().category).toBeUndefined();
  const later = reply(h.peer, "another sibling", 801, agentRoot, agentRoot);
  h.receive([later]);
  expect(h.session.unread.attention("other", later.id).unread).toBe(false);
  expect(relay.lookups).toHaveLength(count);
});

it("deleting one of the viewer's replies keeps the membership its other replies hold", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const agentRoot = message(h.peer, "other", "agent post", 10);
  const older = reply(h.viewer, "my older reply", 11, agentRoot, agentRoot);
  const newer = reply(h.viewer, "my newer reply", 12, agentRoot, agentRoot);
  const sibling = reply(h.peer, "same level", 700, agentRoot, agentRoot);
  relay.store.push(agentRoot, older, newer, sibling, ...busy(h, 499));
  await h.session.unread.ensure();
  h.snapshot();
  const attention = () => h.session.unread.attention("other", sibling.id);
  await vi.waitFor(() =>
    expect(attention()).toMatchObject({ category: "thread", unread: true }),
  );
  const asked = relay.lookups.length;
  relay.store.splice(relay.store.indexOf(newer), 1);
  h.receive([
    signed(h.viewer, {
      kind: 5,
      content: "",
      created_at: 800,
      tags: [
        ["h", "other"],
        ["e", newer.id],
      ],
    }),
  ]);
  // The deleted reply was the lookup's witness; the parent is asked again.
  await vi.waitFor(() => {
    expect(attention()).toMatchObject({ category: "thread", unread: true });
    expect(relay.lookups.length).toBeGreaterThan(asked);
  });
});

it("deleting the viewer's parent and then their reply ends the membership", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const mine = message(h.viewer, "other", "my old post", 10);
  const myReply = reply(h.viewer, "my reply to it", 11, mine, mine);
  const answer = reply(h.peer, "answer", 700, mine, mine);
  relay.store.push(mine, myReply, answer, ...busy(h, 499));
  await h.session.unread.ensure();
  h.snapshot();
  const attention = () => h.session.unread.attention("other", answer.id);
  await vi.waitFor(() =>
    expect(attention()).toMatchObject({ category: "thread", unread: true }),
  );
  const remove = (target: RelayEvent, time: number) => {
    relay.store.splice(relay.store.indexOf(target), 1);
    h.receive([
      signed(h.viewer, {
        kind: 5,
        content: "",
        created_at: time,
        tags: [
          ["h", "other"],
          ["e", target.id],
        ],
      }),
    ]);
  };
  // Another client deletes the parent, then the reply; this client loaded
  // neither into its window.
  expect(h.session.channels.window("other").rows).toEqual([]);
  remove(mine, 800);
  await vi.waitFor(() => {
    expect(attention().pending).toBeUndefined();
    expect(attention()).toMatchObject({ category: "thread", unread: true });
  });
  remove(myReply, 801);
  await vi.waitFor(() => {
    expect(attention().pending).toBeUndefined();
    expect(attention()).toMatchObject({ unread: false });
  });
  expect(attention().category).toBeUndefined();
});

it("lookups for the same parent ID in two channels do not share a result", async () => {
  const h = setup(2);
  const relay = conversationRelay(h);
  const root = message(h.peer, "other", "peer post", 10);
  const mine = reply(h.viewer, "my old reply", 11, root, root);
  // A reply in another channel that deliberately tags the same parent.
  const elsewhere = reply(h.peer, "cross-channel", 700, root, root, "room-1");
  const sibling = reply(h.peer, "same level as me", 701, root, root);
  relay.store.push(root, mine, elsewhere, sibling, ...busy(h, 498));
  await h.session.unread.ensure();
  // The other channel asks first, in the same turn.
  h.session.unread.attention("room-1", elsewhere.id);
  h.session.unread.attention("other", sibling.id);
  await vi.waitFor(() =>
    expect(h.session.unread.attention("other", sibling.id)).toMatchObject({
      category: "thread",
      unread: true,
    }),
  );
  const elsewhereAttention = h.session.unread.attention("room-1", elsewhere.id);
  expect(elsewhereAttention).toMatchObject({ unread: false });
  expect(elsewhereAttention.pending).toBeUndefined();
});

it("a lookup in flight during a cache clear cannot restore its result", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const mine = message(h.viewer, "other", "my old post", 10);
  const answer = reply(h.peer, "answer to me", 700, mine, mine);
  relay.store.push(mine, answer, ...busy(h, 499));
  const base = h.query.getMockImplementation();
  const held = deferred();
  let hold = true;
  h.query.mockImplementation(async (filters, signal) => {
    // Evaluate against the relay now; answer after the clear.
    const rows = (await base?.(filters, signal)) ?? [];
    const lookup =
      filters[0]?.kinds?.includes(9) && (filters[0].ids || filters[0].authors);
    if (hold && lookup) await held.promise;
    return rows;
  });
  await h.session.unread.ensure();
  h.snapshot();
  await vi.waitFor(() => expect(relay.lookups.length).toBeGreaterThan(0));
  await h.clearCache();
  // After the clear, the viewer's post is gone from the relay.
  relay.store.splice(relay.store.indexOf(mine), 1);
  hold = false;
  held.release();
  const asked = relay.lookups.length;
  h.receive([
    roster(h.relay, "other", [h.viewer.pubkey], 11),
    metadata(h.relay, "other", "other", 11),
  ]);
  await h.session.unread.refresh();
  h.snapshot();
  await vi.waitFor(() => expect(relay.lookups.length).toBeGreaterThan(asked));
  await vi.waitFor(() =>
    expect(
      h.session.unread.attention("other", answer.id).pending,
    ).toBeUndefined(),
  );
  expect(h.session.unread.attention("other", answer.id).unread).toBe(false);
});

it("a failed membership lookup stays pending and retries with backoff", async () => {
  const h = setup();
  const relay = conversationRelay(h);
  const mine = message(h.viewer, "other", "my old post", 10);
  const answer = reply(h.peer, "answer to me", 700, mine, mine);
  relay.store.push(mine, answer, ...busy(h, 499));
  relay.fail(true);
  await h.session.unread.ensure();
  const attention = () => h.session.unread.attention("other", answer.id);
  h.snapshot();
  await vi.waitFor(() => expect(relay.lookups.length).toBeGreaterThan(0));
  const failed = relay.lookups.length;
  expect(attention()).toMatchObject({ pending: true, unread: false });
  relay.fail(false);
  // New evidence does not retry at once: the parent stays pending in backoff.
  h.receive([message(h.peer, "other", "new top-level", 800)]);
  h.snapshot();
  await Promise.resolve();
  expect(relay.lookups).toHaveLength(failed);
  await vi.waitFor(
    () =>
      expect(attention()).toMatchObject({ category: "thread", unread: true }),
    { timeout: 3000 },
  );
});

it.each(["clear", "dispose", "revoke", "join"])(
  "late chunk cannot publish or dispatch another after %s",
  async (boundary) => {
    const h = setup(129);
    const held = deferred(),
      fresh = deferred();
    const batches: string[][] = [];
    h.query.mockImplementation(async (filters) => {
      if (!filters[0]?.kinds?.includes(9)) return [];
      batches.push([...(filters[0]["#h"] ?? [])]);
      await (batches.length === 1 ? held.promise : fresh.promise);
      return [h.row];
    });
    const repair = h.session.unread.ensure();
    await vi.waitFor(() => expect(batches).toHaveLength(1));
    if (boundary === "dispose") h.dispose();
    else if (boundary === "clear") await h.clearCache();
    else if (boundary === "join")
      h.receive([roster(h.relay, "new-room", [h.viewer.pubkey], 20)]);
    else h.receive([roster(h.relay, "other", [], 20)]);
    held.release();
    await repair;
    if (boundary === "dispose") {
      expect(batches).toHaveLength(1);
      expect(h.snapshot().observedCount).toBeNull();
      return;
    }
    // The abandoned read starts over against the current membership.
    await vi.waitFor(() => expect(batches).toHaveLength(2));
    expect(h.snapshot().observedCount).toBeNull();
    // A cleared cache keeps membership, so the restart reads the first batch
    // again rather than the abandoned read's later chunk.
    if (boundary === "clear") expect(batches[1]).toEqual(batches[0]);
    fresh.release();
    await h.session.unread.ensure();
    const reread = batches.slice(1).flat();
    if (boundary === "join") {
      expect(reread).toContain("new-room");
      expect(h.snapshot().observedCount).toBe(1);
    } else if (boundary === "clear") {
      expect(reread).toEqual([...h.ids].sort());
      expect(h.snapshot().observedCount).toBe(1);
    } else {
      expect(reread).toHaveLength(128);
      expect(reread).not.toContain("other");
      expect(h.snapshot().observedCount).toBeNull();
    }
  },
);

it("concurrent ensure callers share the active marker/evidence work", async () => {
  const h = setup();
  const release = h.holdMarker();
  const first = h.session.unread.ensure();
  await vi.waitFor(() =>
    expect(h.trace.map(({ kind }) => kind)).toEqual([30078]),
  );
  let finished = false;
  const second = h.session.unread.ensure().then(() => {
    finished = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(finished).toBe(false);
  release();
  await Promise.all([first, second]);
  expect(h.trace.map(({ kind }) => kind)).toEqual([30078, 9, 40003]);
  expect(h.snapshot().observedCount).toBe(1);
});

it("transient startup failure recovers on live reconnect without an automatic retry loop", async () => {
  const h = setup();
  let fail = true;
  h.query.mockImplementation(async (filters) => {
    if (filters[0]?.kinds?.includes(39002))
      return [
        roster(h.relay, "other", [h.viewer.pubkey], 10),
        metadata(h.relay, "other", "other", 10),
      ];
    if (!filters[0]?.kinds?.includes(9)) return [];
    if (fail) throw new Error("Transient evidence failure");
    return [h.row];
  });
  await h.session.unread.ensure();
  expect(h.snapshot().error).toBe("Transient evidence failure");
  const count = h.query.mock.calls.length;
  await h.session.unread.ensure();
  expect(h.query).toHaveBeenCalledTimes(count);
  fail = false;
  h.reconnect();
  await vi.waitFor(() =>
    expect(h.snapshot()).toMatchObject({
      observedCount: 1,
      freshness: "observed",
    }),
  );
  expect(h.snapshot().error).toBeUndefined();
});

it("the recovery tick repairs unread only as a slow backstop after a connection's own repair", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  try {
    const h = setup();
    const answer = h.query.getMockImplementation();
    assert(answer);
    // The reconnect's roster read keeps the joined channel.
    h.query.mockImplementation(async (filters, signal) =>
      filters[0]?.kinds?.includes(39002)
        ? [
            roster(h.relay, "other", [h.viewer.pubkey], 10),
            metadata(h.relay, "other", "other", 10),
          ]
        : answer(filters, signal),
    );
    await h.session.unread.ensure();
    const evidence = () => h.trace.filter(({ kind }) => kind === 9).length;
    const before = evidence();
    h.reconnect();
    await vi.waitFor(() => expect(evidence()).toBe(before + 1));
    // The fake clock still runs; the repair was asked at or before this.
    const repaired = Date.now();
    // A healthy minute: the live stream carried every unread change.
    for (let minute = 1; minute < 15; minute++) {
      vi.setSystemTime(repaired + minute * 60_000 - 1000);
      h.recover();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(evidence()).toBe(before + 1);
    vi.setSystemTime(repaired + UNREAD_BACKSTOP_INTERVAL);
    h.recover();
    await vi.waitFor(() => expect(evidence()).toBe(before + 2));
    h.recover();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(evidence()).toBe(before + 2);
  } finally {
    vi.useRealTimers();
  }
});

it("a live message after a failed unread repair does not cancel its retry", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  try {
    const h = setup();
    let fail = false;
    h.query.mockImplementation(async (filters) => {
      if (filters[0]?.kinds?.includes(39002))
        return [
          roster(h.relay, "other", [h.viewer.pubkey], 10),
          metadata(h.relay, "other", "other", 10),
        ];
      if (!filters[0]?.kinds?.includes(9)) return [];
      if (fail) throw new Error("Transient evidence failure");
      return [h.row];
    });
    // The repair's read, not a lookup for one message.
    const evidence = () =>
      h.query.mock.calls.filter(
        ([filters]) =>
          filters[0]?.include_aux && filters[0]?.kinds?.includes(40002),
      ).length;
    await h.session.unread.ensure();
    fail = true;
    h.reconnect();
    await vi.waitFor(() =>
      expect(h.snapshot()).toMatchObject({
        freshness: "stale",
        error: "Transient evidence failure",
      }),
    );
    fail = false;
    // Live traffic marks the evidence observed, but other channels may still
    // miss what the failed repair would have read.
    h.receive([message(h.peer, "other", "live", 12)]);
    expect(h.snapshot()).toMatchObject({ freshness: "observed" });
    const before = evidence();
    vi.setSystemTime(Date.now() + 60_000);
    h.recover();
    await vi.waitFor(() => expect(evidence()).toBe(before + 1));
  } finally {
    vi.useRealTimers();
  }
});

it("a failed read-state snapshot is retried at once even when the evidence repair succeeds", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  try {
    const h = setup();
    let fail = false;
    h.query.mockImplementation(async (filters) => {
      if (filters[0]?.kinds?.includes(39002))
        return [
          roster(h.relay, "other", [h.viewer.pubkey], 10),
          metadata(h.relay, "other", "other", 10),
        ];
      if (filters[0]?.kinds?.includes(30078) && fail)
        throw new Error("Transient snapshot failure");
      return filters[0]?.kinds?.includes(9) ? [h.row] : [];
    });
    const snapshots = () =>
      h.query.mock.calls.filter(([filters]) =>
        filters[0]?.kinds?.includes(30078),
      ).length;
    await h.session.unread.ensure();
    fail = true;
    const before = snapshots();
    // The backstop's snapshot read fails; its evidence read succeeds.
    vi.setSystemTime(Date.now() + UNREAD_BACKSTOP_INTERVAL);
    h.recover();
    await vi.waitFor(() => expect(snapshots()).toBe(before + 1));
    await vi.waitFor(() =>
      expect(h.session.unread.sync()).toMatchObject({ status: "error" }),
    );
    await vi.waitFor(() =>
      expect(h.snapshot()).toMatchObject({ freshness: "observed" }),
    );
    fail = false;
    vi.setSystemTime(Date.now() + 60_000);
    h.recover();
    await vi.waitFor(() => expect(snapshots()).toBe(before + 2));
  } finally {
    vi.useRealTimers();
  }
});

/** The recovery tick's own reads: unread evidence repairs and marker snapshots. */
function tickReads(h: ReturnType<typeof setup>) {
  const count = (match: (filter: ReadFilter) => boolean) =>
    h.query.mock.calls.filter(([filters]) => filters[0] && match(filters[0]))
      .length;
  return {
    evidence: count(
      (filter) => !!filter.include_aux && !!filter.kinds?.includes(40002),
    ),
    snapshots: count((filter) => !!filter.kinds?.includes(30078)),
  };
}

/** One message larger than the whole evidence window: eviction cannot make room. */
const OVERSIZED = "x".repeat(9 * 1024 * 1024);

it("an evidence overflow is repaired on the next recovery tick", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  try {
    const h = setup();
    const answer = h.query.getMockImplementation();
    assert(answer);
    h.query.mockImplementation(async (filters, signal) =>
      filters[0]?.kinds?.includes(39002)
        ? [
            roster(h.relay, "other", [h.viewer.pubkey], 10),
            metadata(h.relay, "other", "other", 10),
          ]
        : answer(filters, signal),
    );
    await h.session.unread.ensure();
    // The connection's own repair starts the backstop interval.
    h.reconnect();
    await vi.waitFor(() =>
      expect(tickReads(h)).toEqual({ evidence: 2, snapshots: 2 }),
    );
    await vi.waitFor(() => expect(h.snapshot().sampled).toBe(true));
    h.receive([message(h.peer, "other", OVERSIZED, 20)]);
    expect(h.snapshot()).toMatchObject({
      error: "Unread observation capacity reached; refresh available",
    });
    // The overflow emptied the sample; live evidence after it is not one.
    h.receive([message(h.peer, "other", "after the overflow", 40)]);
    expect(h.snapshot()).toMatchObject({ observedCount: 1 });
    expect(h.snapshot().sampled).toBeUndefined();
    const before = tickReads(h).evidence;
    vi.setSystemTime(Date.now() + 60_000);
    h.recover();
    await vi.waitFor(() => expect(tickReads(h).evidence).toBe(before + 1));
  } finally {
    vi.useRealTimers();
  }
});

it("a channel snapshot is sampling only while a repair that can sample it is owed or reading", async () => {
  const h = setup();
  let fail = true;
  let gate: Promise<void> | undefined;
  h.query.mockImplementation(async (filters) => {
    if (filters[0]?.kinds?.includes(39002))
      return [
        roster(h.relay, "other", [h.viewer.pubkey], 10),
        metadata(h.relay, "other", "other", 10),
      ];
    if (!filters[0]?.kinds?.includes(9)) return [];
    await gate;
    if (fail) throw new Error("Transient evidence failure");
    return [h.row];
  });
  // Live evidence before anything asked: `ensure` would start the repair.
  h.receive([message(h.peer, "other", "before any repair", 12)]);
  expect(h.snapshot()).toMatchObject({
    coverage: "observed",
    sampling: true,
  });

  // The first repair fails. Live traffic marks the evidence observed again
  // but samples nothing, and no repair is reading until the recovery tick.
  await h.session.unread.ensure();
  expect(h.snapshot()).toMatchObject({
    freshness: "stale",
    error: "Transient evidence failure",
  });
  expect(h.snapshot().sampling).toBeUndefined();
  h.receive([message(h.peer, "other", "after the failure", 13)]);
  expect(h.snapshot()).toMatchObject({
    freshness: "observed",
    error: "Transient evidence failure",
  });
  expect(h.snapshot().sampled).toBeUndefined();
  expect(h.snapshot().sampling).toBeUndefined();

  // A retry is sampling while it reads, and sampled once it returns.
  fail = false;
  const retry = deferred();
  gate = retry.promise;
  const reads = h.query.mock.calls.length;
  const repair = h.session.unread.refresh();
  await vi.waitFor(() =>
    expect(
      h.query.mock.calls
        .slice(reads)
        .some(([filters]) => filters[0]?.include_aux),
    ).toBe(true),
  );
  expect(h.snapshot().sampling).toBe(true);
  retry.release();
  await repair;
  expect(h.snapshot()).toMatchObject({ sampled: true, freshness: "observed" });
  expect(h.snapshot().sampling).toBeUndefined();
  gate = undefined;

  // An overflow empties the sample; until the next tick nothing reads.
  h.receive([message(h.peer, "other", OVERSIZED, 20)]);
  h.receive([message(h.peer, "other", "after the overflow", 40)]);
  expect(h.snapshot()).toMatchObject({
    freshness: "observed",
    error: "Unread observation capacity reached; refresh available",
  });
  expect(h.snapshot().sampled).toBeUndefined();
  expect(h.snapshot().sampling).toBeUndefined();
});

it("a covered reconnect pays the drop's debt: the next recovery tick reads nothing", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  try {
    const h = setup();
    const answer = h.query.getMockImplementation();
    assert(answer);
    h.query.mockImplementation(async (filters, signal) =>
      filters[0]?.kinds?.includes(39002)
        ? [
            roster(h.relay, "other", [h.viewer.pubkey], 10),
            metadata(h.relay, "other", "other", 10),
          ]
        : answer(filters, signal),
    );
    await h.session.unread.ensure();
    h.reconnect();
    await vi.waitFor(() =>
      expect(tickReads(h)).toEqual({ evidence: 2, snapshots: 2 }),
    );
    h.reconnectCovered();
    // It resumes the markers and repairs the evidence.
    await vi.waitFor(() =>
      expect(tickReads(h)).toEqual({ evidence: 3, snapshots: 2 }),
    );
    await vi.waitFor(() =>
      expect(h.session.unread.sync().status).toBe("reconciled"),
    );
    const before = tickReads(h);
    vi.setSystemTime(Date.now() + 60_000);
    h.recover();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(tickReads(h)).toEqual(before);
  } finally {
    vi.useRealTimers();
  }
});

it("a covered reconnect does not postpone the recovery tick's full unread repair", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  try {
    const h = setup();
    const answer = h.query.getMockImplementation();
    assert(answer);
    h.query.mockImplementation(async (filters, signal) =>
      filters[0]?.kinds?.includes(39002)
        ? [
            roster(h.relay, "other", [h.viewer.pubkey], 10),
            metadata(h.relay, "other", "other", 10),
          ]
        : answer(filters, signal),
    );
    await h.session.unread.ensure();
    // A full repair reads the read-state snapshot; a covered one resumes it.
    const snapshots = () => h.trace.filter(({ kind }) => kind === 30078).length;
    const evidence = () => h.trace.filter(({ kind }) => kind === 9).length;
    h.reconnect();
    await vi.waitFor(() => expect(snapshots()).toBe(2));
    const repaired = Date.now();
    vi.setSystemTime(repaired + 10 * 60_000);
    const before = evidence();
    h.reconnectCovered();
    await vi.waitFor(() => expect(evidence()).toBe(before + 1));
    expect(snapshots()).toBe(2);
    vi.setSystemTime(repaired + UNREAD_BACKSTOP_INTERVAL);
    h.recover();
    await vi.waitFor(() => expect(snapshots()).toBe(3));
  } finally {
    vi.useRealTimers();
  }
});

it("a repair that fills the evidence window keeps batching and samples", async () => {
  const h = setup(129);
  h.receive(
    Array.from({ length: 18 }, (_, i) =>
      message(h.peer, "other", "x".repeat(450000), i + 11),
    ),
  );
  expect(h.snapshot().observedCount).toBe(18);
  let batches = 0;
  h.query.mockImplementation(async (filters) => {
    if (!filters[0]?.kinds?.includes(9)) return [];
    batches++;
    return [message(h.peer, "other", "x".repeat(450000), 40 + batches)];
  });
  await h.session.unread.ensure();
  expect(batches).toBe(2);
  // The first batch's row narrows the window to 13; the second adds one.
  expect(h.snapshot()).toMatchObject({
    observedCount: 14,
    freshness: "observed",
    sampled: true,
  });
  expect(h.snapshot().error).toBeUndefined();
});

it.each(["clear", "dispose", "revoke"])(
  "no evidence dispatch after %s while markers are pending",
  async (boundary) => {
    const h = setup(129);
    const release = h.holdMarker();
    const repair = h.session.unread.ensure();
    await vi.waitFor(() =>
      expect(h.trace.map(({ kind }) => kind)).toEqual([30078]),
    );
    if (boundary === "dispose") h.dispose();
    else if (boundary === "clear") await h.clearCache();
    else h.receive([roster(h.relay, "other", [], 20)]);
    release();
    await repair;
    if (boundary === "dispose") {
      expect(h.trace.map(({ kind }) => kind)).toEqual([30078]);
      return;
    }
    // Only a fresh observation is dispatched: after a clear it reads every
    // channel once, after a revoke it leaves the revoked channel out.
    await h.session.unread.ensure();
    const evidence = h.query.mock.calls
      .map(([filters]) => filters[0])
      .filter((filter) => filter?.kinds?.includes(9));
    if (boundary === "clear") {
      expect(evidence.flatMap((filter) => filter?.["#h"] ?? [])).toEqual(
        [...h.ids].sort(),
      );
      return;
    }
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.["#h"]).not.toContain("other");
  },
);

it("a subscriber clearing cache during progressive publication stops later chunks", async () => {
  const h = setup(129);
  let cleared: Promise<void> | undefined;
  h.session.unread.subscribe({ kind: "channel", channelId: "other" }, () => {
    if (!cleared && h.snapshot().observedCount === 1) cleared = h.clearCache();
  });
  await h.session.unread.ensure();
  await cleared;
  // The abandoned observation never dispatches its later chunk; the clear
  // starts a fresh one from the first batch.
  await h.session.unread.ensure();
  const batches = h.query.mock.calls
    .map(([filters]) => filters[0])
    .filter((filter) => filter?.kinds?.includes(9))
    .map((filter) => filter?.["#h"]?.length);
  expect(batches).toEqual([128, 128, 1]);
  expect(h.snapshot().observedCount).toBe(1);
});

it("explicit refresh bypasses optional profiles for both markers and evidence", async () => {
  const h = setup();
  await h.session.unread.ensure();
  const release = h.holdProfile();
  const profiles = h.session.profiles.ensure([h.peer.pubkey], "background");
  try {
    await h.session.unread.refresh();
    expect(h.profileSignals[0]?.aborted).toBe(false);
    expect(h.trace.map(({ kind }) => kind)).toEqual([
      30078, 9, 40003, 0, 30078, 9,
    ]);
  } finally {
    release();
    await profiles;
  }
}, 15000);

it("observes a channel again when the viewer regains access to it", async () => {
  const h = setup();
  await h.session.unread.ensure();
  expect(h.snapshot().observedCount).toBe(1);
  h.receive([roster(h.relay, "other", [], 20)]);
  expect(h.snapshot().observedCount).toBeNull();
  h.receive([roster(h.relay, "other", [h.viewer.pubkey], 30)]);
  await vi.waitFor(() => expect(h.snapshot().observedCount).toBe(1));
});

// Repair reads of one batch, in dispatch order. Lookups carry ids or authors.
const evidenceReads = (h: ReturnType<typeof setup>) =>
  h.query.mock.calls
    .map(([filters]) => filters[0])
    .filter((f) => f?.kinds?.includes(9) && f["#h"] && !f.authors && !f.ids);
const nowSeconds = () => Math.floor(Date.now() / 1000);
/** The name a relay read gives channels, unlike the name the live roster gave. */
const DISCOVERED = "discovered";
/** Serves one fixed answer to repair reads and the roster to the reconnect's roster read. */
function serve(h: ReturnType<typeof setup>, rows: () => readonly RelayEvent[]) {
  h.query.mockImplementation(async (filters) => {
    if (filters[0]?.kinds?.includes(39002))
      return [
        roster(h.relay, "other", [h.viewer.pubkey], 10),
        metadata(h.relay, "other", DISCOVERED, 20),
      ];
    if (filters[0]?.kinds?.includes(39000))
      return [metadata(h.relay, "other", DISCOVERED, 20)];
    return filters[0]?.kinds?.includes(9) ? [...rows()] : [];
  });
}

/** The first roster read after a live-only roster is a discovery that bumps the
 * access epoch once and so forgets every mark. Take it before observing. Names
 * are read after the roster is applied and its access change has been purged,
 * so a channel named by the read means that discovery is over. */
async function discovered(h: ReturnType<typeof setup>) {
  expect(
    h.session.channels.list().channels.map(({ name }) => name),
  ).not.toContain(DISCOVERED);
  h.reconnect();
  await vi.waitFor(() =>
    expect(
      h.session.channels.list().channels.map(({ name }) => name),
    ).toContain(DISCOVERED),
  );
}

it("a repair after a complete observation reads only near the newest event it returned", async () => {
  const h = setup();
  const newest = nowSeconds() - 1000;
  const row = message(h.peer, "other", "recent", newest);
  serve(h, () => [row]);
  await discovered(h);
  await h.session.unread.ensure();
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  const [first, second] = evidenceReads(h);
  expect(first?.since).toBeUndefined();
  expect(second).toMatchObject({ since: newest - 960, limit: 500 });
  expect(second?.["#h"]).toEqual(first?.["#h"]);
});

it("a batch that returned nothing is read unbounded again", async () => {
  const h = setup();
  serve(h, () => []);
  await discovered(h);
  await h.session.unread.ensure();
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  expect(evidenceReads(h)[1]?.since).toBeUndefined();
});

it("a future-dated event cannot move the next repair past the present", async () => {
  const h = setup();
  const before = nowSeconds();
  const row = message(h.peer, "other", "skewed", before + 100_000);
  serve(h, () => [row]);
  await discovered(h);
  await h.session.unread.ensure();
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  const since = evidenceReads(h)[1]?.since;
  expect(since).toBeGreaterThanOrEqual(before - 960);
  expect(since).toBeLessThanOrEqual(nowSeconds() - 960);
});

it("a repair never reads from before the newest event it already returned", async () => {
  const h = setup();
  const newest = nowSeconds() - 1000;
  let rows = [message(h.peer, "other", "recent", newest)];
  serve(h, () => rows);
  await discovered(h);
  await h.session.unread.ensure();
  // The overlap returns only an older row: the mark must not move back to it.
  rows = [message(h.peer, "other", "older", newest - 200)];
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(3));
  expect(evidenceReads(h)[2]?.since).toBe(newest - 960);
});

it("regaining access reads the batch unbounded, not from the old mark", async () => {
  const h = setup();
  const row = message(h.peer, "other", "recent", nowSeconds() - 1000);
  serve(h, () => [row]);
  await h.session.unread.ensure();
  h.receive([roster(h.relay, "other", [], 20)]);
  h.receive([roster(h.relay, "other", [h.viewer.pubkey], 30)]);
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  expect(evidenceReads(h)[1]?.since).toBeUndefined();
});

it("an explicit refresh re-observes unbounded", async () => {
  const h = setup();
  const row = message(h.peer, "other", "recent", nowSeconds() - 1000);
  serve(h, () => [row]);
  await discovered(h);
  await h.session.unread.ensure();
  await h.session.unread.refresh();
  expect(evidenceReads(h)).toHaveLength(2);
  expect(evidenceReads(h)[1]?.since).toBeUndefined();
});

it("clearing the cache re-observes unbounded", async () => {
  const h = setup();
  const row = message(h.peer, "other", "recent", nowSeconds() - 1000);
  serve(h, () => [row]);
  await discovered(h);
  await h.session.unread.ensure();
  await h.clearCache();
  h.receive([
    roster(h.relay, "other", [h.viewer.pubkey], 20),
    metadata(h.relay, "other", "other", 20),
  ]);
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  expect(evidenceReads(h)[1]?.since).toBeUndefined();
});

it("a full evidence window drops its oldest rows, keeping the rest and the batch mark", async () => {
  const h = setup();
  const recent = nowSeconds() - 1000;
  const row = message(h.peer, "other", "recent", recent);
  serve(h, () => [row]);
  await discovered(h);
  await h.session.unread.ensure();
  expect(h.snapshot()).toMatchObject({ observedCount: 1, sampled: true });
  h.receive(
    Array.from({ length: 19 }, (_, i) =>
      message(h.peer, "other", "x".repeat(450000), recent + 1 + i),
    ),
  );
  // 8 MiB holds 18; the 19th narrows the window to the 13 newest.
  expect(h.snapshot()).toMatchObject({
    observedCount: 13,
    freshness: "observed",
    sampled: true,
  });
  expect(h.snapshot().error).toBeUndefined();
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  expect(evidenceReads(h)[1]?.since).toBe(recent - 960);
});

it("evicting a deletion also evicts the message it deleted", async () => {
  const h = setup();
  const deleted = message(h.peer, "other", "deleted", 100);
  // A skewed clock dates the deletion before every other row.
  const removal = signed(h.peer, {
    kind: 5,
    content: "",
    created_at: 1,
    tags: [
      ["e", deleted.id],
      ["h", "other"],
    ],
  });
  h.receive([deleted, removal]);
  expect(h.snapshot().observedCount).toBe(0);
  h.receive(
    Array.from({ length: 19 }, (_, i) =>
      message(h.peer, "other", "x".repeat(450000), 10 + i),
    ),
  );
  // Kept alone, the deleted message would count as the 14th.
  expect(h.snapshot().observedCount).toBe(13);
});

it("a busy channel filling the evidence window keeps a quiet channel's older unread", async () => {
  const h = setup(2);
  h.receive([message(h.peer, "room-1", "quiet", 5)]);
  h.receive(
    Array.from({ length: 19 }, (_, i) =>
      message(h.peer, "other", "x".repeat(450000), 10 + i),
    ),
  );
  expect(h.snapshot().observedCount).toBe(13);
  expect(
    h.session.unread.snapshot({ kind: "channel", channelId: "room-1" })
      .observedCount,
  ).toBe(1);
});

it("capacity overflow discards the mark with the evidence it described", async () => {
  const h = setup();
  const recent = nowSeconds() - 1000;
  const row = message(h.peer, "other", "recent", recent);
  serve(h, () => [row]);
  await discovered(h);
  await h.session.unread.ensure();
  h.receive([message(h.peer, "other", OVERSIZED, recent + 1)]);
  expect(h.snapshot().error).toBe(
    "Unread observation capacity reached; refresh available",
  );
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  expect(evidenceReads(h)[1]?.since).toBeUndefined();
});

/** A relay that honors `limit` (newest first) and `since` on evidence reads, and
 * answers every roster read with all the viewer's channels. */
function serveWindow(
  h: ReturnType<typeof setup>,
  rows: () => readonly RelayEvent[],
) {
  h.query.mockImplementation(async (filters) => {
    const filter = filters[0];
    if (filter?.kinds?.includes(39002))
      return h.ids.flatMap((id) => [
        roster(h.relay, id, [h.viewer.pubkey], 10),
        metadata(h.relay, id, DISCOVERED, 20),
      ]);
    if (filter?.kinds?.includes(39000))
      return h.ids.map((id) => metadata(h.relay, id, DISCOVERED, 20));
    if (!filter?.kinds?.includes(9) || filter.ids || filter.authors) return [];
    return rows()
      .filter((event) => event.created_at >= (filter.since ?? 0))
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
      .slice(0, filter.limit ?? Infinity);
  });
}

it("a read cut off at its limit installs no bound, so a freed slot still shows an older unread message", async () => {
  const h = setup(2);
  const t = nowSeconds();
  const busy = Array.from({ length: 500 }, (_, i) =>
    message(h.peer, "other", `busy ${i}`, t - 100 - i),
  );
  // Older than the newest busy message by more than the repair overlap.
  const quiet = message(h.peer, "room-1", "quiet", t - 5000);
  let rows: readonly RelayEvent[] = [...busy, quiet];
  serveWindow(h, () => rows);
  const quietCount = () =>
    h.session.unread.snapshot({ kind: "channel", channelId: "room-1" })
      .observedCount;
  await discovered(h);
  await h.session.unread.ensure();
  // The busy channel filled the sample; the quiet message was cut off.
  expect(evidenceReads(h)[0]).toMatchObject({ limit: 500 });
  expect(quietCount()).not.toBe(1);
  // One recent message is deleted; its slot is free for the quiet one.
  rows = rows.filter((event) => event !== busy[0]);
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  expect(evidenceReads(h)[1]?.since).toBeUndefined();
  await vi.waitFor(() => expect(quietCount()).toBe(1));
});

it("a bounded read that comes back at its limit drops the bound for the next read", async () => {
  const h = setup();
  const t = nowSeconds();
  let rows: readonly RelayEvent[] = [
    message(h.peer, "other", "first", t - 100),
    message(h.peer, "other", "second", t - 101),
  ];
  serveWindow(h, () => rows);
  await discovered(h);
  await h.session.unread.ensure();
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  // The first read was short, so the second one is bounded.
  expect(evidenceReads(h)[1]?.since).toBe(t - 100 - 960);
  // A burst fills the bounded read to its limit: it may have cut rows off.
  rows = Array.from({ length: 500 }, (_, i) =>
    message(h.peer, "other", `burst ${i}`, t - 50 - i),
  );
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(3));
  expect(evidenceReads(h)[2]?.since).toBeDefined();
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(4));
  expect(evidenceReads(h)[3]?.since).toBeUndefined();
});

/** Holds the next repair read until released; later reads answer at once. */
function holdNextRepair(h: ReturnType<typeof setup>) {
  const gate = deferred();
  const answer = h.query.getMockImplementation();
  assert(answer);
  let held = false;
  h.query.mockImplementation(async (filters, signal) => {
    const filter = filters[0];
    if (
      !held &&
      filter?.kinds?.includes(9) &&
      filter["#h"] &&
      !filter.authors &&
      !filter.ids
    ) {
      held = true;
      await gate.promise;
    }
    return answer(filters, signal);
  });
  return gate.release;
}

it("a bounded repair answered after a live overflow restores no mark and keeps the overflow error", async () => {
  const h = setup();
  const recent = nowSeconds() - 1000;
  const row = message(h.peer, "other", "recent", recent);
  serve(h, () => [row]);
  await discovered(h);
  await h.session.unread.ensure();
  const release = holdNextRepair(h);
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  expect(evidenceReads(h)[1]?.since).toBe(recent - 960);
  const running = h.session.unread.ensure();
  // Live traffic overflows the evidence while the bounded read is out.
  h.receive([message(h.peer, "other", OVERSIZED, 11)]);
  const overflowed = {
    observedCount: null,
    freshness: "stale",
    error: "Unread observation capacity reached; refresh available",
  };
  expect(h.snapshot()).toMatchObject(overflowed);
  release();
  await running;
  expect(h.snapshot()).toMatchObject(overflowed);
  // The next repair reads in full: the late answer did not restore its mark.
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(3));
  expect(evidenceReads(h)[2]?.since).toBeUndefined();
});

it("an explicit refresh during a bounded repair waits for it, then reads in full", async () => {
  const h = setup();
  const recent = nowSeconds() - 1000;
  const row = message(h.peer, "other", "recent", recent);
  serve(h, () => [row]);
  let markers = 0;
  const answer = h.query.getMockImplementation();
  assert(answer);
  h.query.mockImplementation(async (filters, signal) => {
    const result = await answer(filters, signal);
    if (filters[0]?.kinds?.includes(30078)) markers++;
    return result;
  });
  await discovered(h);
  await h.session.unread.ensure();
  const release = holdNextRepair(h);
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(2));
  expect(evidenceReads(h)[1]?.since).toBe(recent - 960);
  const answered = markers;
  const refreshed = h.session.unread.refresh();
  // The refresh has synced markers and reached the running repair, still held.
  await vi.waitFor(() => expect(markers).toBe(answered + 1));
  release();
  await refreshed;
  expect(evidenceReads(h)).toHaveLength(3);
  expect(evidenceReads(h)[2]?.since).toBeUndefined();
  expect(h.snapshot()).toMatchObject({
    observedCount: 1,
    freshness: "observed",
  });
});

it("a refresh asked while a repair's answer is being accepted still reads in full", async () => {
  const h = setup();
  const recent = nowSeconds() - 1000;
  let rows = [message(h.peer, "other", "recent", recent)];
  serve(h, () => rows);
  await discovered(h);
  await h.session.unread.ensure();
  rows = [...rows, message(h.peer, "other", "newer", recent + 10)];
  let refreshed: Promise<void> | undefined;
  // Accepting the repair's answer notifies subscribers synchronously.
  const stop = h.session.unread.subscribe(
    { kind: "channel", channelId: "other" },
    () => {
      if (!refreshed && h.snapshot().observedCount === 2)
        refreshed = h.session.unread.refresh();
    },
  );
  try {
    h.reconnect();
    await vi.waitFor(() => expect(refreshed).toBeDefined());
    await refreshed;
  } finally {
    stop();
  }
  expect(evidenceReads(h)).toHaveLength(3);
  expect(evidenceReads(h)[1]?.since).toBe(recent - 960);
  expect(evidenceReads(h)[2]?.since).toBeUndefined();
});

it("renaming a channel does not move the batches, so they keep their bounds", async () => {
  const h = setup(130);
  const recent = nowSeconds() - 1000;
  const names = new Map(h.ids.map((id) => [id, `n-${id}`]));
  const rows = new Map(
    h.ids.map((id) => [id, message(h.peer, id, "recent", recent)]),
  );
  h.query.mockImplementation(async (filters) => {
    const filter = filters[0];
    if (filter?.kinds?.includes(39002))
      return h.ids.flatMap((id) => [
        roster(h.relay, id, [h.viewer.pubkey], 10),
        metadata(h.relay, id, names.get(id) ?? id, 20),
      ]);
    if (filter?.kinds?.includes(39000))
      return h.ids.map((id) => metadata(h.relay, id, names.get(id) ?? id, 20));
    if (!filter?.kinds?.includes(9) || filter.authors || filter.ids) return [];
    return (filter["#h"] ?? []).flatMap((id) => rows.get(id) ?? []);
  });
  h.reconnect();
  await vi.waitFor(() =>
    expect(
      h.session.channels.list().channels.map(({ name }) => name),
    ).toContain("n-other"),
  );
  await h.session.unread.ensure();
  expect(evidenceReads(h).map((read) => read?.since)).toEqual([
    undefined,
    undefined,
  ]);
  // Sorted by name, "other" moves from the first batch to the last.
  names.set("other", "zzz");
  h.receive([metadata(h.relay, "other", "zzz", 30)]);
  await vi.waitFor(() =>
    expect(
      h.session.channels.list().channels.map(({ name }) => name),
    ).toContain("zzz"),
  );
  h.reconnect();
  await vi.waitFor(() => expect(evidenceReads(h)).toHaveLength(4));
  expect(evidenceReads(h).map((read) => read?.since)).toEqual([
    undefined,
    undefined,
    recent - 960,
    recent - 960,
  ]);
});
