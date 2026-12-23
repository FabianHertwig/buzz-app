import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage, ChannelWindow } from "./contracts";
import { createOwnMessages } from "./own-messages";
import { createRelaySession } from "./session";
import {
  bounds,
  flush,
  keypair,
  message,
  metadata,
  roster,
  signed,
  unsigned,
} from "./testing";
import type { LiveCallbacks } from "./live";
import type { ReadFilter, RelayEvent } from "./events";

const relay = keypair(),
  viewer = keypair(),
  author = keypair();
const channel = "a";
const others = Array.from({ length: 30 }, (_, n) =>
  message(author, channel, `other ${n}`, 1000 + n),
);
const topLevel = (event: RelayEvent) =>
  !event.tags.some(([name]) => name === "e");
const mine = (content: string, time: number, tags: string[][] = []) =>
  message(viewer, channel, content, time, tags);
const overlay = (kind: number, target: string, content = "") =>
  signed(viewer, {
    kind,
    content,
    created_at: 1100,
    tags: [
      ["h", channel],
      ["e", target],
    ],
  });
const replies = (count: number, time: number) =>
  Array.from({ length: count }, (_, n) =>
    mine(`reply ${n}`, time, [["e", others[0]?.id ?? "", "", "reply"]]),
  );
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

/** A channel whose loaded page holds 20 newer messages by someone else, on a
 * relay that ignores nothing but top-level requests for one author. */
async function open(
  held: readonly RelayEvent[],
  lookup: (found: RelayEvent[]) => Promise<RelayEvent[]> = async (found) =>
    found,
) {
  const events = [...others, ...held];
  const lookups: ReadFilter[] = [];
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    scope: "https://relay.example",
    media: () => undefined,
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
    async query(filters) {
      const answers = filters.map(async (f) => {
        if (f.ids) return events.filter(({ id }) => f.ids?.includes(id));
        if (!f["#h"] && !f["#e"]) return [];
        const found = events
          .filter(
            (event) =>
              (!f.kinds || f.kinds.includes(event.kind)) &&
              (!f.authors || f.authors.includes(event.pubkey)) &&
              (!f.top_level || topLevel(event)) &&
              (!f["#e"] ||
                event.tags.some(
                  ([name, value]) =>
                    name === "e" && f["#e"]?.includes(value ?? ""),
                )) &&
              (f.since === undefined || event.created_at >= f.since) &&
              (f.until === undefined ||
                event.created_at < f.until ||
                (event.created_at === f.until &&
                  event.id > (f.before_id ?? ""))),
          )
          .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
          .slice(0, f.limit);
        const last = found.at(-1);
        if (f.top_level && last)
          return [
            ...found,
            bounds(relay, channel, "head", {
              has_more: true,
              next_cursor: { created_at: last.created_at, id: last.id },
            }),
          ];
        if (!f.authors?.includes(viewer.pubkey) || !f.kinds?.includes(9))
          return found;
        lookups.push(f);
        return lookup(found);
      });
      return (await Promise.all(answers)).flat();
    },
  });
  cleanup.push(owner.dispose);
  live.receive([
    metadata(relay, channel, "Alpha"),
    roster(relay, channel, [viewer.pubkey, author.pubkey]),
  ]);
  const { channels } = owner.session;
  channels.ensure(channel);
  await vi.waitFor(() =>
    expect(channels.window(channel)).toMatchObject({
      status: "ready",
      hasMore: true,
    }),
  );
  return {
    live,
    lookups,
    latest: () => channels.latestOwn?.(channel),
    subscribe: () =>
      channels.subscribeLatestOwn?.(channel, () => {}) ?? (() => {}),
  };
}

it("finds the viewer's latest top-level message once, past their thread replies, with its edits", async () => {
  const latest = mine("latest", 3);
  const h = await open([
    mine("older", 2),
    latest,
    ...replies(5, 4),
    overlay(40003, latest.id, "edited"),
  ]);
  await flush();
  expect(h.lookups).toHaveLength(0);
  const stop = h.subscribe();
  expect(h.latest()).toBe("pending");
  await vi.waitFor(() =>
    expect(h.latest()).toMatchObject({ id: latest.id, content: "edited" }),
  );
  stop();
  h.subscribe();
  await flush();
  expect(h.lookups).toHaveLength(1);
  // A message sent since is the latest.
  const sent = mine("sent", 1200);
  h.live.receive([sent]);
  expect(h.latest()).toMatchObject({ id: sent.id });
  h.live.receive([overlay(5, sent.id)]);
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: latest.id }));
  expect(h.lookups).toHaveLength(2);
  // Deleted while a message box is open: no longer known, and not asked again.
  h.live.receive([overlay(5, latest.id)]);
  expect(h.latest()).toBe("unknown");
  await flush();
  expect(h.lookups).toHaveLength(2);
});

it("asks again when a message box opens after the viewer posted elsewhere", async () => {
  const latest = mine("latest", 3);
  const elsewhere = mine("from another device", 900);
  let found = [latest];
  const h = await open([latest], async () => found);
  h.subscribe()();
  const stop = h.subscribe();
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: latest.id }));
  stop();
  found = [elsewhere, latest];
  // Older than the loaded messages, so none of those settles it.
  h.live.receive([elsewhere]);
  h.subscribe();
  await vi.waitFor(() =>
    expect(h.latest()).toMatchObject({ id: elsewhere.id }),
  );
});

it("drops a lookup whose message box closed as its answer arrived", async () => {
  const answers: ((found: RelayEvent[]) => void)[] = [];
  const h = await open(
    [],
    () => new Promise((resolve) => answers.push(resolve)),
  );
  const stop = h.subscribe();
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  stop();
  h.subscribe();
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[0]?.([mine("dropped", 3)]);
  await flush();
  expect(h.latest()).toBe("pending");
  answers[1]?.([]);
  await vi.waitFor(() => expect(h.latest()).toBe("none"));
});

it("reads one page, and tells a page of thread replies from never having posted", async () => {
  const busy = await open([mine("too old", 2), ...replies(50, 4)]);
  busy.subscribe();
  await vi.waitFor(() => expect(busy.latest()).toBe("unknown"));
  expect(busy.lookups).toHaveLength(1);

  const quiet = await open(replies(3, 4));
  quiet.subscribe();
  await vi.waitFor(() => expect(quiet.latest()).toBe("none"));

  const loaded = await open([mine("loaded", 1100)]);
  loaded.subscribe();
  await flush();
  expect(loaded.latest()).toMatchObject({ content: "loaded" });
  expect(loaded.lookups).toHaveLength(0);
});

it("takes the later of two messages sent in the second that ends the page", async () => {
  // The relay lists the earlier one first, by its lower ID.
  let pair: RelayEvent[];
  let salt = 0;
  do
    pair = ["1", "900"].map((ms) =>
      mine(`at ${ms}${" ".repeat(salt++)}`, 3, [["ms", ms]]),
    );
  while ((pair[0]?.id ?? "") > (pair[1]?.id ?? ""));
  const h = await open([...replies(49, 4), ...pair]);
  h.subscribe();
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: pair[1]?.id }));
  expect(h.lookups).toHaveLength(2);
});

it("asks again after a failed or interrupted lookup once the connection is back", async () => {
  const latest = mine("latest", 3);
  let answer: () => Promise<RelayEvent[]> = async () => {
    throw new Error("Refused");
  };
  const h = await open([latest], () => answer());
  h.live.state({ status: "connected", routes: [] });
  h.subscribe();
  await vi.waitFor(() => expect(h.latest()).toBe("unknown"));
  // New messages alone don't repeat it.
  h.live.receive([message(author, channel, "new", 1200)]);
  await flush();
  expect(h.lookups).toHaveLength(1);
  const reconnect = () => {
    h.live.state({ status: "retrying", routes: [] });
    h.live.state({ status: "connected", routes: [] });
    h.live.established(channel);
  };
  answer = () => new Promise(() => {});
  reconnect();
  await vi.waitFor(() => expect(h.lookups).toHaveLength(2));
  answer = async () => [latest];
  reconnect();
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: latest.id }));
});

it("forgets the message when the viewer loses the channel", async () => {
  const h = await open([mine("latest", 3)]);
  h.subscribe();
  await vi.waitFor(() =>
    expect(h.latest()).toMatchObject({ content: "latest" }),
  );
  h.live.receive([roster(relay, channel, [author.pubkey], 1_700_000_100)]);
  await vi.waitFor(() => expect(typeof h.latest()).toBe("string"));
});

/** The lookup over a channel window and a relay the test controls. */
function controlled(answer: () => Promise<RelayEvent[]>) {
  const state = {
    time: 0,
    window: {
      status: "ready",
      rows: [],
      hasMore: true,
    } as Partial<ChannelWindow>,
    answer,
    overlays: async (): Promise<RelayEvent[]> => [],
  };
  const windowListeners = new Set<() => void>();
  const row = ({ id, pubkey, created_at }: RelayEvent) =>
    ({ id, authorId: pubkey, createdAt: created_at }) as ChannelMessage;
  const own = createOwnMessages({
    viewer: viewer.pubkey,
    window: () => state.window as ChannelWindow,
    subscribeWindow(_id, listener) {
      windowListeners.add(listener);
      return () => windowListeners.delete(listener);
    },
    read: async (_id, [filter]) =>
      filter?.authors ? state.answer() : state.overlays(),
    canRead: () => true,
    canAccess: () => true,
    visible: (events) => events,
    fold: (_id, events) =>
      events
        .filter(
          ({ id, kind }) =>
            kind === 9 &&
            !events.some(
              (event) =>
                event.kind === 5 &&
                event.tags.some(([, value]) => value === id),
            ),
        )
        .map(row),
    maxAge: 1000,
    now: () => state.time,
    notify: (listener) => listener(),
    changed: () => {},
  });
  cleanup.push(own.dispose);
  return {
    state,
    own,
    row,
    latest: () => own.snapshot(channel),
    subscribe: () => own.subscribe(channel, () => {}),
    show(window: Partial<ChannelWindow>) {
      state.window = { ...state.window, ...window };
      for (const listener of windowListeners) listener();
    },
  };
}

it.each(["expired", "failed"])(
  "asks again once history loads in a channel reopened after its answer %s",
  async (kind) => {
    const h = controlled(async () => {
      if (kind === "failed") throw new Error("Refused");
      return [mine("old", 3)];
    });
    const stop = h.subscribe();
    await vi.waitFor(() => expect(h.latest()).not.toBe("pending"));
    stop();
    if (kind === "expired") h.state.time = 2000;
    const newer = mine("newer", 4);
    h.state.answer = async () => [newer];
    h.show({ status: "loading" });
    h.subscribe();
    await flush();
    h.show({ status: "ready" });
    await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: newer.id }));
  },
);

it("looks past the viewer's message in an older stretch of history, and falls back to it", async () => {
  const older = mine("older", 3);
  const latest = mine("latest", 900);
  const h = controlled(async () => [latest, older]);
  h.show({ rows: [h.row(older)], hasNewer: true });
  h.subscribe();
  expect(h.latest()).toBe("pending");
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: latest.id }));

  const failing = controlled(async () => {
    throw new Error("Refused");
  });
  failing.show({ rows: [failing.row(older)], hasNewer: true });
  failing.subscribe();
  await vi.waitFor(() =>
    expect(failing.latest()).toMatchObject({ id: older.id }),
  );

  // One that answers but can't tell is no reason to use the older message.
  const unsure = controlled(async () => replies(50, 950));
  unsure.show({ rows: [unsure.row(older)], hasNewer: true });
  unsure.subscribe();
  await vi.waitFor(() => expect(unsure.latest()).toBe("unknown"));
  h.own.receive([overlay(5, latest.id)]);
  expect(h.latest()).toBe("unknown");
});

it("holds no answer once the viewer posts a later message, even mid-lookup, but keeps it for an older one", async () => {
  const older = mine("older", 2);
  const held = mine("held", 3);
  const later = mine("later", 900);
  const h = controlled(async () => [held]);
  const stop = h.subscribe();
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: held.id }));
  stop();
  h.own.receive([older, held]);
  expect(h.latest()).toMatchObject({ id: held.id });
  h.own.receive([later]);
  expect(h.latest()).toBe("pending");
  // One read before the message was sent, answered after it.
  let release!: (found: RelayEvent[]) => void;
  h.state.answer = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  h.subscribe();
  await flush();
  const last = mine("last", 901);
  h.state.answer = async () => [last, later];
  h.own.receive([last]);
  release([later]);
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: last.id }));
});

it("asks again when a message box reopens after the found message was deleted", async () => {
  const earlier = mine("earlier", 2);
  const latest = mine("latest", 3);
  let found = [latest, earlier];
  const h = await open([latest, earlier], async () => found);
  const stop = h.subscribe();
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: latest.id }));
  h.live.receive([overlay(5, latest.id)]);
  expect(h.latest()).toBe("unknown");
  stop();
  found = [earlier];
  h.subscribe();
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: earlier.id }));
});

it("takes the later of two in the page's last second when the newest message was deleted, and never a deleted one", async () => {
  let pair: RelayEvent[];
  let salt = 0;
  do
    pair = ["1", "900"].map((ms) =>
      mine(`at ${ms}${" ".repeat(salt++)}`, 3, [["ms", ms]]),
    );
  while ((pair[0]?.id ?? "") > (pair[1]?.id ?? ""));
  const deleted = mine("deleted", 5);
  // Also gone, and it names the first with a plain tag, which is no reply.
  const naming = mine("names it", 4, [["e", deleted.id]]);
  const h = await open([
    deleted,
    naming,
    ...replies(47, 4),
    ...pair,
    overlay(5, deleted.id),
    overlay(5, naming.id),
  ]);
  h.subscribe();
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: pair[1]?.id }));
});

it("skips messages deleted while the newest one's edits are read", async () => {
  const [oldest, older, latest] = [mine("a", 2), mine("b", 3), mine("c", 4)];
  const h = controlled(async () => [latest, older, oldest] as RelayEvent[]);
  let answer!: () => void;
  h.state.overlays = () =>
    new Promise((resolve) => {
      answer = () => resolve([]);
    });
  h.subscribe();
  await vi.waitFor(() => expect(answer).toBeDefined());
  h.state.overlays = async () => [];
  h.own.receive([overlay(5, latest?.id ?? ""), overlay(5, older?.id ?? "")]);
  answer();
  await vi.waitFor(() => expect(h.latest()).toMatchObject({ id: oldest?.id }));
});

it("drops orphaned auxiliary events from observed views once trim evicts their last retained target", async () => {
  const target = mine("held target", 3);
  const events = [...others, target];
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    scope: "https://relay.example",
    media: () => undefined,
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
    async query(filters) {
      return filters.flatMap((f) => {
        if (!f["#h"]) return [];
        const found = events
          .filter(
            (event) =>
              (!f.kinds || f.kinds.includes(event.kind)) &&
              (!f.authors || f.authors.includes(event.pubkey)) &&
              (!f.top_level || topLevel(event)),
          )
          .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
          .slice(0, f.limit);
        const last = found.at(-1);
        if (f.top_level && last)
          return [
            ...found,
            bounds(relay, channel, "head", {
              has_more: true,
              next_cursor: { created_at: last.created_at, id: last.id },
            }),
          ];
        return found;
      });
    },
  });
  cleanup.push(owner.dispose);
  live.state({ status: "connected", routes: [] });
  live.receive([
    metadata(relay, channel, "Alpha"),
    roster(relay, channel, [viewer.pubkey, author.pubkey]),
    metadata(relay, "other", "Other"),
    roster(relay, "other", [viewer.pubkey, author.pubkey]),
  ]);

  const { channels } = owner.session;
  channels.ensure(channel);
  await vi.waitFor(() =>
    expect(channels.window(channel)).toMatchObject({
      status: "ready",
      hasMore: true,
    }),
  );

  const stopTarget = channels.subscribeLatestOwn?.(channel, () => {});
  expect(stopTarget).toBeDefined();
  await vi.waitFor(() =>
    expect(channels.latestOwn?.(channel)).toMatchObject({ id: target.id }),
  );

  live.receive(
    [
      unsigned(author, {
        kind: 9,
        content: "x".repeat(8_500_000),
        created_at: 2000,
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
          created_at: 2001 + index,
          tags: [],
        }),
      ],
      { phase: "live" },
    );
  }

  const view = owner.session.observe([{ kinds: [7], limit: 50 }], {
    passive: true,
  });
  cleanup.push(view.dispose);
  const reaction = unsigned(author, {
    kind: 7,
    content: "+",
    created_at: 2100,
    tags: [
      ["h", channel],
      ["e", target.id],
    ],
  });
  live.receive([reaction], { phase: "live", channelId: channel });
  expect(view.snapshot().events.map((item) => item.id)).toContain(reaction.id);

  stopTarget?.();
  for (let index = 1; index <= 32; index++) {
    const stopIdle = channels.subscribeLatestOwn?.(`idle-${index}`, () => {});
    stopIdle?.();
  }

  live.receive(
    [
      unsigned(keypair(), {
        kind: 0,
        content: JSON.stringify({ name: "Unrelated" }),
        created_at: 2200,
        tags: [],
      }),
    ],
    { phase: "live" },
  );

  expect(view.snapshot().events.map((item) => item.id)).not.toContain(
    reaction.id,
  );
});
