import { afterEach, expect, it, vi } from "vitest";
import { BACKGROUND_MS } from "./background-lane";
import type { LiveCallbacks } from "./live";
import { createRelaySession } from "./session";
import {
  bounds,
  type Key,
  keypair,
  metadata,
  roster,
  scriptedTransport,
  signed,
  unsigned,
} from "./testing";

// Messages in conversations that are not shown reach the session's
// subscribers at a fixed rate. These cases send the same per-agent cadence
// from 50 and 300 agents and check that subscribers hear no more from the
// larger crowd, while reads, shown conversations and access changes stay
// immediate.
afterEach(() => vi.useRealTimers());

const CHANNELS = 60;
const epoch = 1_800_000_000;

function background() {
  const viewer = keypair(),
    relay = keypair();
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession(
    {
      ...wire.transport,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} }, backgroundLane: true },
  );
  live.state({ status: "connected", routes: [] });
  const channels = [
    ...Array.from({ length: CHANNELS }, (_, index) => `c${index}`),
    "shown",
  ];
  live.receive(channels.map((id) => roster(relay, id, [viewer.pubkey])));
  const stopWindow = owner.session.channels.subscribeWindow("shown", () => {});
  const heard = { list: 0, inbox: 0 };
  /** When any subscriber woke. One wake can reach a subscriber through more
   * than one of the session's projections. */
  const woke = new Set<number>();
  owner.session.channels.subscribeList(() => {
    heard.list++;
    woke.add(Date.now());
  });
  owner.session.unread.subscribeInbox(() => {
    heard.inbox++;
    woke.add(Date.now());
  });
  let serial = 0;
  const say = (
    key: Key,
    channelId: string,
    at = Math.floor(Date.now() / 1000),
  ) => {
    // The fixed-rate case sends 1,750 messages; signing them would take
    // most of its time.
    const event = unsigned(key, {
      kind: 9,
      content: `message ${++serial}`,
      created_at: at,
      tags: [["h", channelId]],
    });
    live.receive([event], { phase: "live", channelId });
    return event;
  };
  const preview = (id: string) =>
    owner.session.channels.list().channels.find((channel) => channel.id === id)
      ?.preview;
  return {
    owner,
    live,
    viewer,
    relay,
    heard,
    woke,
    say,
    preview,
    dispose() {
      stopWindow();
      owner.dispose();
    },
  };
}

/** Messages per conversation in their latest second. Messages in one second
 * order by id, so any of them can lead the preview. */
function sameSecond() {
  const latest = new Map<string, { at: number; contents: string[] }>();
  return {
    add(channelId: string, event: { created_at: number; content: string }) {
      const second = latest.get(channelId);
      if (second?.at === event.created_at) second.contents.push(event.content);
      else
        latest.set(channelId, {
          at: event.created_at,
          contents: [event.content],
        });
    },
    of: (channelId: string) => latest.get(channelId)?.contents ?? [],
  };
}

it("tells session subscribers of background messages at a fixed rate, however many agents post", () => {
  const keys = Array.from({ length: 300 }, () => keypair());
  const run = (agents: number) => {
    vi.useFakeTimers();
    vi.setSystemTime(epoch * 1000);
    const h = background();
    try {
      h.woke.clear();
      const latest = sameSecond();
      // Each agent posts every 2s in a conversation that is not shown.
      for (let ms = 0; ms < 10_000; ms += 10) {
        for (const [index, key] of keys.slice(0, agents).entries())
          if (Math.floor((index * 2000) / agents / 10) * 10 === ms % 2000) {
            const channelId = `c${index % CHANNELS}`;
            const event = h.say(key, channelId);
            latest.add(channelId, event);
            // Reads see each message at once.
            expect(latest.of(channelId)).toContain(h.preview(channelId));
          }
        vi.advanceTimersByTime(10);
      }
      const wakes = h.woke.size;
      // A shown conversation hears at once.
      const before = h.heard.list;
      const [key = keypair()] = keys;
      h.say(key, "shown");
      expect(h.heard.list).toBeGreaterThan(before);
      return wakes;
    } finally {
      h.dispose();
    }
  };
  const ticks = 10_000 / BACKGROUND_MS;
  for (const agents of [50, 300]) {
    expect(run(agents)).toBeLessThanOrEqual(ticks);
  }
});

it("tells subscribers at once of access changes and the viewer's own messages in background conversations", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const h = background();
  try {
    h.say(keypair(), "c1");
    const owed = h.heard.list;
    h.live.receive([roster(h.relay, "added", [h.viewer.pubkey], epoch)]);
    expect(h.heard.list).toBeGreaterThan(owed);
    expect(
      h.owner.session.channels
        .list()
        .channels.some((channel) => channel.id === "added"),
    ).toBe(true);
    const before = h.heard.list;
    h.say(h.viewer, "c3");
    expect(h.heard.list).toBeGreaterThan(before);
    expect(h.preview("c3")).toBeDefined();
  } finally {
    h.dispose();
  }
});

it("tells background subscribers within one tick, while open threads, notifications, live listeners and revocations stay immediate", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const h = background();
  const incoming: string[] = [];
  const live: string[] = [];
  h.owner.session.subscribeIncoming((messages) => {
    for (const message of messages) incoming.push(message.messageId);
  });
  h.owner.session.subscribeLive((batch) => {
    for (const event of batch.events) live.push(event.id);
  });
  try {
    // A background message waits at most one tick, and steady traffic does
    // not push that tick back.
    const before = h.heard.list;
    const first = h.say(keypair(), "c1");
    expect(incoming).toEqual([first.id]);
    expect(live).toEqual([first.id]);
    vi.advanceTimersByTime(BACKGROUND_MS - 10);
    h.say(keypair(), "c2");
    expect(h.heard.list).toBe(before);
    vi.advanceTimersByTime(10);
    expect(h.heard.list).toBeGreaterThan(before);

    // An open thread shows its conversation until it closes. Each message
    // here is a second newer, so it leads the preview.
    const root = h.say(keypair(), "c5");
    vi.advanceTimersByTime(1000);
    const thread = h.owner.session.thread("c5", root.id);
    const opened = h.heard.list;
    h.say(keypair(), "c5");
    expect(h.heard.list).toBeGreaterThan(opened);
    thread.dispose();
    vi.advanceTimersByTime(1000);
    const closed = h.heard.list;
    h.say(keypair(), "c5");
    expect(h.heard.list).toBe(closed);
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(h.heard.list).toBeGreaterThan(closed);

    // A revocation tells what background batches still owe, at once, and the
    // next tick owes nothing more.
    h.say(keypair(), "c6");
    const owed = h.heard.list;
    h.live.receive([roster(h.relay, "c7", [], epoch + 60)]);
    expect(h.heard.list).toBeGreaterThan(owed);
    expect(
      h.owner.session.channels
        .list()
        .channels.some((channel) => channel.id === "c7"),
    ).toBe(false);
    const settled = h.heard.list;
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(h.heard.list).toBe(settled);
  } finally {
    h.dispose();
  }
});

it("tells plugin views and held conversations at once, and keeps announcing past a failing subscriber", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const h = background();
  try {
    // A plugin view of a background conversation hears its events at once.
    const view = h.owner.session.observe([
      { kinds: [9], "#h": ["c1"], limit: 20 },
    ]);
    let viewed = 0;
    const stopView = view.subscribe(() => viewed++);
    h.say(keypair(), "c1");
    expect(viewed).toBeGreaterThan(0);
    stopView();
    view.dispose();
    vi.advanceTimersByTime(BACKGROUND_MS);

    // A held conversation, and every conversation under a hold without one,
    // is told at once until the hold ends.
    const releaseOne = h.owner.session.foreground("c2");
    let before = h.heard.list;
    h.say(keypair(), "c2");
    expect(h.heard.list).toBeGreaterThan(before);
    releaseOne();
    before = h.heard.list;
    h.say(keypair(), "c2", epoch + 1);
    expect(h.heard.list).toBe(before);
    vi.advanceTimersByTime(BACKGROUND_MS);
    const releaseAll = h.owner.session.foreground();
    before = h.heard.list;
    h.say(keypair(), "c3");
    expect(h.heard.list).toBeGreaterThan(before);
    releaseAll();

    // A subscriber that throws on a tick does not cost the others theirs.
    const stopThrowing = h.owner.session.channels.subscribeList(() => {
      throw new Error("subscriber failed");
    });
    let later = 0;
    const stopLater = h.owner.session.channels.subscribeList(() => later++);
    h.say(keypair(), "c4");
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(later).toBeGreaterThan(0);
    expect(error).toHaveBeenCalled();
    stopThrowing();
    stopLater();
  } finally {
    h.dispose();
    error.mockRestore();
  }
});

it("skips refiltering deletion-watching views on unmatched live batches", () => {
  vi.useFakeTimers();
  const h = background();
  try {
    const view = h.owner.session.observe(
      [{ kinds: [9, 5], "#h": ["c0"], limit: 50 }],
      { passive: true },
    );
    let notifications = 0;
    const stopView = view.subscribe(() => {
      notifications++;
    });

    const authorKey = keypair();
    const first = h.say(authorKey, "c0", epoch + 1);
    const removal = unsigned(authorKey, {
      kind: 5,
      content: "",
      created_at: epoch + 2,
      tags: [
        ["e", first.id],
        ["h", "c0"],
      ],
    });
    h.live.receive([removal], { phase: "live", channelId: "c0" });
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(view.snapshot().events.map((item) => item.id)).toContain(removal.id);

    const beforeUnmatched = notifications;
    for (let index = 0; index < 20; index++) {
      h.live.receive(
        [
          unsigned(keypair(), {
            kind: 0,
            content: JSON.stringify({ name: `Agent ${index}` }),
            created_at: epoch + 10 + index,
            tags: [],
          }),
        ],
        { phase: "live" },
      );
    }
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(notifications).toBe(beforeUnmatched);

    const second = h.say(authorKey, "c0", epoch + 40);
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(notifications).toBeGreaterThan(beforeUnmatched);
    expect(view.snapshot().events.map((item) => item.id)).toContain(second.id);

    stopView();
    view.dispose();
  } finally {
    h.dispose();
  }
});

it("drops orphaned auxiliary events from observed views when a channel window replaces its retained events", async () => {
  const viewer = keypair(),
    relay = keypair(),
    author = keypair();
  const baseTime = 1_700_000_000;
  const target = unsigned(author, {
    kind: 9,
    content: "original target",
    created_at: baseTime + 1000,
    tags: [["h", "c0"]],
  });
  const middle = unsigned(author, {
    kind: 9,
    content: "middle probe message",
    created_at: baseTime + 500,
    tags: [["h", "c0"]],
  });
  const older = unsigned(author, {
    kind: 9,
    content: "older page message",
    created_at: baseTime,
    tags: [["h", "c0"]],
  });
  const base = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession(
    {
      ...base.transport,
      async query(filters) {
        const filter = filters[0];
        if (!filter?.top_level || filter["#h"]?.[0] !== "c0") return [];
        const suffix =
          filter.until !== undefined && filter.before_id
            ? `${filter.until}:${filter.before_id}`
            : "head";
        if (filter.until === undefined) {
          return [
            target,
            bounds(relay, "c0", suffix, {
              has_more: true,
              next_cursor: { created_at: target.created_at, id: target.id },
            }),
          ];
        }
        if (filter.until >= target.created_at) {
          return [
            middle,
            bounds(relay, "c0", suffix, {
              has_more: true,
              next_cursor: { created_at: middle.created_at, id: middle.id },
            }),
          ];
        }
        return [
          older,
          bounds(relay, "c0", suffix, {
            has_more: false,
            next_cursor: null,
          }),
        ];
      },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  try {
    live.state({ status: "connected", routes: [] });
    live.receive([
      roster(relay, "c0", [viewer.pubkey, author.pubkey]),
      roster(relay, "other", [viewer.pubkey, author.pubkey]),
    ]);

    const stopWindow = owner.session.channels.subscribeWindow("c0", () => {});
    owner.session.channels.ensure("c0");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    live.receive(
      [
        unsigned(author, {
          kind: 9,
          content: "x".repeat(8_500_000),
          created_at: baseTime + 2000,
          tags: [["h", "other"]],
        }),
      ],
      { phase: "live", channelId: "other" },
    );
    const recentFiller = JSON.stringify({ name: "y".repeat(3_000_000) });
    for (let index = 0; index < 3; index++) {
      live.receive(
        [
          unsigned(keypair(), {
            kind: 0,
            content: recentFiller,
            created_at: baseTime + 2001 + index,
            tags: [],
          }),
        ],
        { phase: "live" },
      );
    }

    const view = owner.session.observe([{ kinds: [5], limit: 50 }], {
      passive: true,
    });
    const removal = unsigned(author, {
      kind: 5,
      content: "",
      created_at: epoch + 1,
      tags: [["e", target.id]],
    });
    live.receive([removal], { phase: "live" });
    expect(view.snapshot().events.map((item) => item.id)).toContain(removal.id);

    const controller = new AbortController();
    const seek = owner.session.channels.seek;
    expect(seek).toBeDefined();
    await seek?.("c0", baseTime, controller.signal);

    live.receive(
      [
        unsigned(keypair(), {
          kind: 0,
          content: JSON.stringify({ name: "Unrelated" }),
          created_at: epoch + 20,
          tags: [],
        }),
      ],
      { phase: "live" },
    );

    expect(view.snapshot().events.map((item) => item.id)).not.toContain(
      removal.id,
    );

    view.dispose();
    stopWindow();
  } finally {
    owner.dispose();
  }
});

it("does not deliver queued observeAccepted callbacks after dispose during revocation", () => {
  const viewer = keypair(),
    relay = keypair(),
    author = keypair();
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession(
    {
      ...wire.transport,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  try {
    live.state({ status: "connected", routes: [] });
    live.receive([
      roster(relay, "c0", [viewer.pubkey, author.pubkey]),
      roster(relay, "c1", [viewer.pubkey, author.pubkey]),
    ]);

    const delivered: string[] = [];
    let targetStream!: ReturnType<typeof owner.session.observeAccepted>;
    const triggerStream = owner.session.observeAccepted([9], () => {}, {
      onReset() {
        const queued = unsigned(author, {
          kind: 9,
          content: "queued during revoke",
          created_at: epoch + 10,
          tags: [["h", "c0"]],
        });
        live.receive([queued], { phase: "live", channelId: "c0" });
      },
    });
    targetStream = owner.session.observeAccepted(
      [9],
      (events) => {
        for (const event of events) delivered.push(event.id);
      },
      {
        onReset() {
          targetStream.dispose();
        },
      },
    );

    live.receive([roster(relay, "c1", [author.pubkey], epoch + 20)]);
    expect(delivered).toEqual([]);

    triggerStream.dispose();
  } finally {
    owner.dispose();
  }
});

it("drops orphaned auxiliary events from observed views when disk catch-up replaces restored window events", async () => {
  const viewer = keypair(),
    relay = keypair(),
    author = keypair();
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const restoredTarget = signed(author, {
    kind: 9,
    content: "Restored target",
    created_at: epoch - 10,
    tags: [["h", "c0"]],
  });
  const fresh = signed(author, {
    kind: 9,
    content: "Fresh head",
    created_at: epoch + 10,
    tags: [["h", "c0"]],
  });
  const owner = createRelaySession(
    {
      ...wire.transport,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      persistence: {
        read: async () => [
          {
            channelId: "c0",
            savedAt: Date.now() - 1_000,
            events: [
              restoredTarget,
              bounds(relay, "c0", "head", {
                has_more: false,
                next_cursor: null,
              }),
            ],
            profiles: [],
          },
        ],
        write: async () => {},
        remove: async () => {},
        retain: async () => {},
        clear: async () => {},
        close() {},
      },
      prepared: true,
      outboxStorage: { load: () => [], save() {} },
    },
  );
  try {
    live.state({ status: "connecting", routes: [] });
    owner.session.channels.ensureList();
    await vi.waitFor(() => expect(wire.pending.length).toBeGreaterThan(0));
    while (wire.pending.length) {
      wire
        .next()
        .respond([
          metadata(relay, "c0", "c0"),
          roster(relay, "c0", [viewer.pubkey, author.pubkey]),
          metadata(relay, "other", "other"),
          roster(relay, "other", [viewer.pubkey, author.pubkey]),
        ]);
    }
    await owner.restore();
    const stopWindow = owner.session.channels.subscribeWindow("c0", () => {});
    owner.session.channels.ensure("c0");
    await vi.waitFor(() =>
      expect(
        owner.session.channels
          .window("c0")
          .rows.some((row) => row.id === restoredTarget.id),
      ).toBe(true),
    );
    while (wire.pending.length) {
      wire.next().fail(new Error("offline"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    live.receive(
      [
        unsigned(author, {
          kind: 9,
          content: "x".repeat(8_500_000),
          created_at: epoch + 2000,
          tags: [["h", "other"]],
        }),
      ],
      { phase: "live", channelId: "other" },
    );
    const recentFiller = JSON.stringify({ name: "y".repeat(3_000_000) });
    for (let index = 0; index < 3; index++) {
      live.receive(
        [
          unsigned(keypair(), {
            kind: 0,
            content: recentFiller,
            created_at: epoch + 2001 + index,
            tags: [],
          }),
        ],
        { phase: "live" },
      );
    }

    const view = owner.session.observe([{ kinds: [5], limit: 50 }], {
      passive: true,
    });
    const removal = unsigned(author, {
      kind: 5,
      content: "",
      created_at: epoch + 1,
      tags: [["e", restoredTarget.id]],
    });
    live.receive([removal], { phase: "live" });
    expect(view.snapshot().events.map((item) => item.id)).toContain(removal.id);

    live.state({ status: "connected", routes: [] });
    live.established("c0");
    await vi.waitFor(() => expect(wire.pending.length).toBeGreaterThan(0));
    while (wire.pending.length) {
      const request = wire.next();
      if (request.filters.some((filter) => filter.top_level)) {
        request.respond([
          fresh,
          bounds(relay, "c0", "head", { has_more: false, next_cursor: null }),
        ]);
      } else {
        request.respond([]);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await vi.waitFor(() =>
      expect(
        owner.session.channels
          .window("c0")
          .rows.some((row) => row.id === fresh.id),
      ).toBe(true),
    );

    live.receive(
      [
        unsigned(keypair(), {
          kind: 0,
          content: JSON.stringify({ name: "Unrelated" }),
          created_at: epoch + 20,
          tags: [],
        }),
      ],
      { phase: "live" },
    );

    expect(view.snapshot().events.map((item) => item.id)).not.toContain(
      removal.id,
    );

    view.dispose();
    stopWindow();
  } finally {
    owner.dispose();
  }
});
