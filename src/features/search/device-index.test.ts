import { afterEach, expect, test, vi } from "vitest";
import { ReadError } from "../relay/errors";
import type { ReadFilter, RelayEvent } from "../relay/events";
import type { LiveCallbacks } from "../relay/live";
import type { RelayData, RelaySnapshot } from "../relay/service";
import { createRelaySession } from "../relay/session";
import {
  keypair,
  message,
  metadata,
  roster,
  signed,
  unsigned,
} from "../relay/testing";
import { startDeviceIndex } from "./device-index";

function queryEvents(
  events: readonly RelayEvent[],
  filters: readonly ReadFilter[],
) {
  return filters.flatMap((filter) =>
    events
      .filter((event) => {
        const tagged = (name: string, values: readonly string[] | undefined) =>
          !values ||
          event.tags.some(
            ([key, value]) => key === name && values.includes(value ?? ""),
          );
        return (
          (!filter.ids || filter.ids.includes(event.id)) &&
          (!filter.kinds || filter.kinds.includes(event.kind)) &&
          (!filter.authors || filter.authors.includes(event.pubkey)) &&
          (filter.since === undefined || event.created_at >= filter.since) &&
          (filter.until === undefined || event.created_at <= filter.until) &&
          (!filter.before_id ||
            filter.until === undefined ||
            event.created_at < filter.until ||
            event.id > filter.before_id) &&
          (!filter.search ||
            filter.search
              .toLowerCase()
              .split(/\s+/)
              .every((term) =>
                event.content
                  .toLowerCase()
                  .split(/\W+/)
                  .some((word) => word.startsWith(term)),
              )) &&
          tagged("h", filter["#h"]) &&
          tagged("d", filter["#d"]) &&
          tagged("p", filter["#p"]) &&
          tagged("e", filter["#e"])
        );
      })
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
      .slice(
        ((filter.page ?? 1) - 1) * (filter.limit ?? 500),
        (filter.page ?? 1) * (filter.limit ?? 500),
      ),
  );
}

const viewer = keypair();
const author = keypair();
const relay = keypair();
const dispose: (() => void)[] = [];
afterEach(() => {
  for (const stop of dispose.splice(0)) stop();
  vi.useRealTimers();
});

async function fixture(events: RelayEvent[], privateLab = false, cap?: number) {
  const all = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey, author.pubkey]),
    metadata(
      relay,
      "lab",
      "lab",
      1_700_000_000,
      privateLab ? [["private"]] : [],
    ),
    roster(relay, "lab", [viewer.pubkey, author.pubkey]),
    // Readable but not joined: a preview, kept out of the index.
    metadata(relay, "away", "away"),
    roster(relay, "away", [author.pubkey]),
    ...events,
  ];
  // Message reads; the index must make none of its own.
  let reads = 0;
  const open = async () => {
    const owner = createRelaySession({
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      media: () => undefined,
      async query(filters) {
        if (filters.some((filter) => filter.kinds?.includes(9))) reads++;
        return queryEvents(all, filters);
      },
    });
    dispose.push(owner.dispose);
    vi.useRealTimers();
    await owner.session.channels.ensureList();
    vi.useFakeTimers();
    return owner;
  };
  const owner = await open();
  let snapshot: RelaySnapshot = {
    status: "ready",
    generation: 1,
    scope: "community:viewer",
    session: owner.session,
  };
  const listeners = new Set<() => void>();
  const data = {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as RelayData;
  const before = reads;
  const index = startDeviceIndex(data, cap);
  dispose.push(index.dispose);
  // Let the session settle its channel list, as the app does before search.
  await vi.advanceTimersByTimeAsync(5000);
  const found = (query = "quartz") =>
    index
      .search(query, 20)
      .map((m) => m.text)
      .sort();
  return {
    all,
    owner,
    index,
    found,
    readsOf: () => reads - before,
    open,
    publish(next: Partial<RelaySnapshot>) {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
  };
}

test("holds what the session receives in channels you're in, with no reads of its own", async () => {
  const now = Math.floor(Date.now() / 1000);
  const crew = message(author, "crew", "Crew quartz", now - 60);
  const away = message(author, "away", "Preview quartz", now - 60);
  const { owner, found, readsOf } = await fixture([crew, away]);
  expect(found()).toEqual([]);
  expect(readsOf()).toBe(0);
  // The app reads both, as opening the channels would.
  await owner.session.read([{ ids: [crew.id, away.id], limit: 2 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Crew quartz"]);
});

test("past the cap, the oldest messages leave first", async () => {
  const now = Math.floor(Date.now() / 1000);
  // Arrival order differs from age: the oldest arrives last.
  const said = [
    message(author, "crew", "Newest quartz", now - 10),
    message(author, "crew", "Newer quartz", now - 20),
    message(author, "crew", "Older quartz", now - 30),
    message(author, "crew", "Oldest quartz", now - 40),
  ];
  const { owner, found } = await fixture(said, false, 3);
  for (const m of said) {
    await owner.session.read([{ ids: [m.id], limit: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(found()).toEqual(["Newer quartz", "Newest quartz"]);
});

test("a deletion removes its message and keeps it out when it arrives again; one that doesn't apply removes nothing", async () => {
  const now = Math.floor(Date.now() / 1000);
  const live = message(author, "crew", "Live quartz", now - 10);
  const moderated = message(author, "crew", "Moderated quartz", now - 10);
  const kept = message(author, "lab", "Kept quartz", now - 10);
  const stranger = keypair();
  const { owner, found } = await fixture([
    live,
    moderated,
    kept,
    signed(author, {
      kind: 5,
      content: "",
      created_at: now,
      tags: [
        ["h", "crew"],
        ["e", live.id],
        ["k", "9"],
      ],
    }),
    signed(author, {
      kind: 9005,
      content: "",
      created_at: now,
      tags: [
        ["h", "crew"],
        ["e", moderated.id],
      ],
    }),
    signed(stranger, {
      kind: 5,
      content: "",
      created_at: now,
      tags: [
        ["h", "lab"],
        ["e", kept.id],
      ],
    }),
  ]);
  await owner.session.read([
    { ids: [live.id, moderated.id, kept.id], limit: 3 },
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Kept quartz", "Live quartz", "Moderated quartz"]);
  await owner.session.read([{ kinds: [5, 9005], limit: 10 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Kept quartz"]);
  await owner.session.read([{ ids: [live.id], limit: 1 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Kept quartz"]);
});

test("losing a channel removes its messages at once", async () => {
  const now = Math.floor(Date.now() / 1000);
  const said = [
    message(viewer, "lab", "Lab quartz", now - 60),
    message(viewer, "crew", "Crew quartz", now - 60),
  ];
  const { all, owner, index, found } = await fixture(said, true);
  await owner.session.read([{ ids: said.map((m) => m.id), limit: 2 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Crew quartz", "Lab quartz"]);
  const lab = index.search("lab quartz", 20)[0]?.id ?? "";
  all.push(roster(relay, "lab", [author.pubkey], 1_700_000_100));
  await owner.session.read([
    { kinds: [39002], "#d": ["lab"], authors: [relay.pubkey], limit: 1 },
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Crew quartz"]);
  expect(index.has(lab)).toBe(false);
});

test("a new session empties the index and fills it from its own traffic; signing out empties it", async () => {
  const now = Math.floor(Date.now() / 1000);
  const crew = message(author, "crew", "Crew quartz", now - 60);
  const later = message(author, "crew", "Later quartz", now - 30);
  const { owner, found, publish, open } = await fixture([crew, later]);
  await owner.session.read([{ ids: [crew.id], limit: 1 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Crew quartz"]);
  const next = await open();
  publish({ status: "connecting" });
  publish({ status: "ready", generation: 2, session: next.session });
  expect(found()).toEqual([]);
  await vi.advanceTimersByTimeAsync(5000);
  await next.session.read([{ ids: [later.id], limit: 1 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Later quartz"]);
  publish({ status: "disconnected" });
  expect(found()).toEqual([]);
});

test("clears the index on cache clear and applies incremental deletions without losing unrelated messages", async () => {
  const now = Math.floor(Date.now() / 1000);
  const kept = message(author, "crew", "Kept quartz", now - 60);
  const removed = message(author, "crew", "Removed quartz", now - 50);
  const removal = signed(author, {
    kind: 5,
    content: "",
    created_at: now - 40,
    tags: [
      ["e", removed.id],
      ["h", "crew"],
    ],
  });
  const unrelatedProfile = signed(author, {
    kind: 0,
    content: JSON.stringify({ name: "Author" }),
    created_at: now - 30,
    tags: [],
  });
  const { owner, index, found } = await fixture([
    kept,
    removed,
    removal,
    unrelatedProfile,
  ]);
  await owner.session.read([{ ids: [kept.id, removed.id], limit: 2 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Kept quartz", "Removed quartz"]);

  await owner.session.read([{ ids: [removal.id], limit: 1 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Kept quartz"]);
  expect(index.has(removed.id)).toBe(false);

  await owner.session.read([{ ids: [unrelatedProfile.id], limit: 1 }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(found()).toEqual(["Kept quartz"]);

  owner.clearCache();
  expect(found()).toEqual([]);
  expect(index.has(kept.id)).toBe(false);
});

test("keeps deletion tombstones across cache clear so reconnect does not resurrect remotely deleted own sends", async () => {
  const now = Math.floor(Date.now() / 1000);
  const ownMsg = message(viewer, "crew", "Own quartz message", now - 20);
  const all: RelayEvent[] = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey, author.pubkey]),
  ];
  let live!: LiveCallbacks;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      media: () => undefined,
      writer: {
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
      async query(filters) {
        return queryEvents(all, filters);
      },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      outboxStorage: {
        load: async () => [
          { event: ownMsg, signed: ownMsg, delivery: "accepted" },
        ],
        save() {},
      },
    },
  );
  dispose.push(owner.dispose);
  live.state({ status: "connected", routes: [] });
  owner.session.channels.ensureList();
  await vi.waitFor(() =>
    expect(owner.session.channels.list().status).toBe("ready"),
  );

  const snapshot: RelaySnapshot = {
    status: "ready",
    generation: 1,
    scope: "community:viewer",
    session: owner.session,
  };
  const data = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as RelayData;
  const index = startDeviceIndex(data);
  dispose.push(index.dispose);

  await vi.waitFor(() =>
    expect(index.search("quartz", 20).map((m) => m.text)).toEqual([
      "Own quartz message",
    ]),
  );

  const deletion = signed(viewer, {
    kind: 5,
    content: "",
    created_at: now - 10,
    tags: [
      ["h", "crew"],
      ["e", ownMsg.id],
    ],
  });
  live.receive([deletion], { phase: "live", channelId: "crew" });
  expect(index.search("quartz", 20)).toEqual([]);

  await owner.clearCache();
  expect(index.search("quartz", 20)).toEqual([]);

  live.state({ status: "connecting", routes: [] });
  expect(index.search("quartz", 20)).toEqual([]);
});

test("evicts all messages on denyAll and only the denied channel on denyChannel when channel list is in error", async () => {
  const now = Math.floor(Date.now() / 1000);
  const crewMsg = message(author, "crew", "Crew quartz", now - 60);
  const labMsg = message(author, "lab", "Lab quartz", now - 60);
  const all: RelayEvent[] = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey, author.pubkey]),
    metadata(relay, "lab", "lab", 1_700_000_000, [["private"]]),
    roster(relay, "lab", [viewer.pubkey, author.pubkey]),
    crewMsg,
    labMsg,
  ];
  let rosterError: Error | undefined;
  let denyLabRead = false;
  const openSession = async () => {
    const owner = createRelaySession({
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      media: () => undefined,
      async query(filters) {
        if (rosterError && filters.some((f) => f.kinds?.includes(39002))) {
          throw rosterError;
        }
        if (denyLabRead && filters.some((f) => f["#h"]?.includes("lab"))) {
          throw new ReadError(
            "denied",
            "restricted: not a channel member",
            403,
          );
        }
        return queryEvents(all, filters);
      },
    });
    dispose.push(owner.dispose);
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().status).toBe("ready"),
    );
    const snapshot: RelaySnapshot = {
      status: "ready",
      generation: 1,
      scope: "community:viewer",
      session: owner.session,
    };
    const data = {
      snapshot: () => snapshot,
      subscribe: () => () => {},
    } as unknown as RelayData;
    const index = startDeviceIndex(data);
    dispose.push(index.dispose);
    await owner.session.read([{ ids: [crewMsg.id, labMsg.id], limit: 2 }]);
    return { owner, index };
  };

  const first = await openSession();
  expect(
    first.index
      .search("quartz", 20)
      .map((m) => m.text)
      .sort(),
  ).toEqual(["Crew quartz", "Lab quartz"]);
  rosterError = new ReadError("denied", "restricted: denied", 403);
  first.owner.session.channels.refreshList?.();
  await vi.waitFor(() =>
    expect(first.owner.session.channels.list().status).toBe("error"),
  );
  expect(first.index.search("quartz", 20)).toEqual([]);

  rosterError = undefined;
  const second = await openSession();
  expect(
    second.index
      .search("quartz", 20)
      .map((m) => m.text)
      .sort(),
  ).toEqual(["Crew quartz", "Lab quartz"]);
  rosterError = new ReadError("unavailable", "Relay read failed (500)", 500);
  second.owner.session.channels.refreshList?.();
  await vi.waitFor(() =>
    expect(second.owner.session.channels.list().status).toBe("error"),
  );
  denyLabRead = true;
  second.owner.session.channels.ensure("lab");
  await vi.waitFor(() =>
    expect(second.owner.session.channels.revoked?.("lab")).toBe(true),
  );
  expect(second.owner.session.channels.list().status).toBe("error");
  expect(second.index.search("quartz", 20).map((m) => m.text)).toEqual([
    "Crew quartz",
  ]);
});

test("device-index subscribers see purged unread inbox during channel revocation", async () => {
  const now = Math.floor(Date.now() / 1000);
  const labMsg = signed(author, {
    kind: 9,
    content: "Lab quartz",
    created_at: now + 60,
    tags: [
      ["h", "lab"],
      ["p", viewer.pubkey],
    ],
  });
  const all: RelayEvent[] = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey, author.pubkey]),
    metadata(relay, "lab", "lab", 1_700_000_000, [["private"]]),
    roster(relay, "lab", [viewer.pubkey, author.pubkey]),
    labMsg,
  ];
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    media: () => undefined,
    async query(filters) {
      return queryEvents(all, filters);
    },
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  dispose.push(owner.dispose);
  live.state({ status: "connected", routes: [] });
  owner.session.channels.ensureList();
  await vi.waitFor(() =>
    expect(owner.session.channels.list().status).toBe("ready"),
  );
  const snapshot: RelaySnapshot = {
    status: "ready",
    generation: 1,
    scope: "community:viewer",
    session: owner.session,
  };
  const data = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as RelayData;
  const index = startDeviceIndex(data);
  dispose.push(index.dispose);

  live.receive([labMsg], { phase: "live", channelId: "lab" });
  expect(index.search("quartz", 20).map((m) => m.text)).toEqual(["Lab quartz"]);
  expect(
    owner.session.unread.inbox().items.some((item) => item.channelId === "lab"),
  ).toBe(true);

  const inboxDuringRevoke: boolean[] = [];
  const stopSub = index.subscribe(() => {
    inboxDuringRevoke.push(
      owner.session.unread
        .inbox()
        .items.some((item) => item.channelId === "lab"),
    );
  });
  dispose.push(stopSub);

  live.receive([roster(relay, "lab", [author.pubkey], 1_700_000_100)]);
  expect(inboxDuringRevoke.length).toBeGreaterThan(0);
  expect(inboxDuringRevoke).toEqual(inboxDuringRevoke.map(() => false));
});

test("keeps the newest 2,000 indexed messages across live disconnect after non-search traffic evicts recent, honoring deletions", async () => {
  const now = Math.floor(Date.now() / 1000);
  const all: RelayEvent[] = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey, author.pubkey]),
  ];
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    media: () => undefined,
    async query(filters) {
      return queryEvents(all, filters);
    },
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  dispose.push(owner.dispose);
  live.state({ status: "connected", routes: [] });
  owner.session.channels.ensureList();
  await vi.waitFor(() =>
    expect(owner.session.channels.list().status).toBe("ready"),
  );

  const snapshot: RelaySnapshot = {
    status: "ready",
    generation: 1,
    scope: "community:viewer",
    session: owner.session,
  };
  const data = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as RelayData;
  const index = startDeviceIndex(data);
  dispose.push(index.dispose);

  const messages = Array.from({ length: 2_005 }, (_, i) =>
    unsigned(author, {
      kind: 9,
      content: `Entry ${i} quartz`,
      created_at: now - 5_000 + i,
      tags: [["h", "crew"]],
    }),
  );
  live.receive(messages, { phase: "live", channelId: "crew" });

  const deletedTarget = messages[2_004];
  const newestKept = messages[2_003];
  const oldestKept = messages[4];
  const newestDropped = messages[3];
  const oldestDropped = messages[0];
  if (
    !deletedTarget ||
    !newestKept ||
    !oldestKept ||
    !newestDropped ||
    !oldestDropped
  )
    throw new Error("missing fixture message");
  live.receive(
    [
      unsigned(author, {
        kind: 5,
        content: "",
        created_at: now,
        tags: [
          ["h", "crew"],
          ["e", deletedTarget.id],
        ],
      }),
    ],
    { phase: "live", channelId: "crew" },
  );
  expect(index.has(deletedTarget.id)).toBe(false);
  expect(index.has(oldestDropped.id)).toBe(true);
  expect(index.has(newestKept.id)).toBe(true);

  const reactions = Array.from({ length: 4_096 }, (_, i) =>
    unsigned(author, {
      kind: 7,
      content: "+",
      created_at: now + 1 + i,
      tags: [
        ["h", "crew"],
        ["e", newestKept.id],
      ],
    }),
  );
  live.receive(reactions, { phase: "live", channelId: "crew" });

  live.state({ status: "connecting", routes: [] });

  expect(index.has(newestKept.id)).toBe(true);
  expect(index.has(oldestKept.id)).toBe(true);
  expect(index.has(newestDropped.id)).toBe(false);
  expect(index.has(oldestDropped.id)).toBe(false);
  expect(index.has(deletedTarget.id)).toBe(false);
  expect(index.search("Entry 2003 quartz", 5).map((m) => m.id)).toContain(
    newestKept.id,
  );
});

test("re-ingests skipped messages once the channel list loads or a previewed public channel is joined", async () => {
  const now = Math.floor(Date.now() / 1000);
  const earlyOne = message(author, "crew", "Early one quartz", now - 30);
  const earlyTwo = message(author, "crew", "Early two quartz", now - 20);
  const preview = message(author, "away", "Preview away quartz", now - 10);
  const listEvents: RelayEvent[] = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey, author.pubkey]),
    metadata(relay, "away", "away", 1_700_000_000, [["public"]]),
    roster(relay, "away", [author.pubkey]),
  ];
  let resolveList!: () => void;
  const listGate = new Promise<void>((resolve) => {
    resolveList = resolve;
  });
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    media: () => undefined,
    async query(filters) {
      if (
        filters.some(
          (filter) =>
            filter.kinds?.includes(39000) || filter.kinds?.includes(39002),
        )
      ) {
        await listGate;
        return queryEvents(listEvents, filters);
      }
      return [];
    },
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  dispose.push(owner.dispose);
  live.state({ status: "connected", routes: [] });
  owner.session.channels.ensureList();

  const snapshot: RelaySnapshot = {
    status: "ready",
    generation: 1,
    scope: "community:viewer",
    session: owner.session,
  };
  const data = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as RelayData;
  const index = startDeviceIndex(data);
  dispose.push(index.dispose);

  live.receive([earlyOne, earlyTwo], { phase: "live", channelId: "crew" });
  expect(index.search("quartz", 20)).toEqual([]);

  resolveList();
  await vi.waitFor(() =>
    expect(owner.session.channels.list().status).toBe("ready"),
  );
  expect(
    index
      .search("quartz", 20)
      .map((m) => m.text)
      .sort(),
  ).toEqual(["Early one quartz", "Early two quartz"]);

  live.receive([
    metadata(relay, "away", "away", 1_700_000_000, [["public"]]),
    roster(relay, "away", [author.pubkey]),
  ]);
  live.receive([preview], { phase: "live", channelId: "away" });
  expect(
    index
      .search("quartz", 20)
      .map((m) => m.text)
      .sort(),
  ).toEqual(["Early one quartz", "Early two quartz"]);

  live.receive([roster(relay, "away", [author.pubkey, viewer.pubkey], now)]);
  expect(
    index
      .search("quartz", 20)
      .map((m) => m.text)
      .sort(),
  ).toEqual(["Early one quartz", "Early two quartz", "Preview away quartz"]);
});
