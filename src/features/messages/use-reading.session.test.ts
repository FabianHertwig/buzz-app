// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useReading } from "./use-reading";
import type { RelayEvent } from "../relay/events";
import type { ReadStateSigning } from "../relay/read-state-host";
import { readJournal, type ReadJournal } from "../relay/read-state-storage";
import {
  applied,
  conversationRow,
  memoryStorage,
  scriptedRelay,
  threadRow,
  totals,
} from "../relay/activity-relay-fixture";
import { createRelaySession } from "../relay/session";
import { keypair, message, metadata, roster } from "../relay/testing";
import {
  decodeReadState,
  signReadState,
  // @ts-expect-error Test the production Node codec with disposable identities.
} from "../../../browser-host/read-state.mjs";

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const stop of stops.splice(0)) stop();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A real unread session with one channel, and a focused 500px list. */
async function setup(
  build: (
    post: (content: string, at: number, tags?: string[][]) => RelayEvent,
    viewer: string,
  ) => RelayEvent[],
  { dm = false, activity = false } = {},
) {
  // A relay that serves `/buzz/v1`, in a build that takes unread from it.
  if (activity) vi.stubEnv("VITE_BUZZ_RELAY_V1_UNREAD", "on");
  // Before the session, so its clock is the test's too.
  vi.useFakeTimers();
  const scripted = scriptedRelay();
  // Every read of its list is answered, with the rows changed since the last:
  // a failed one would put off the next.
  let changed: ReturnType<typeof threadRow>[] = [];
  let reads = 0;
  const request = scripted.host.request;
  scripted.host.request = (path, body, signal) => {
    if (body === undefined) {
      scripted.read({ rows: changed, totals: null, marker: `200.${++reads}` });
      changed = [];
    }
    return request(path, body, signal);
  };
  const viewer = keypair(),
    relay = keypair(),
    alice = keypair();
  let journal: ReadJournal | undefined;
  let failing = false;
  let receive: (events: readonly RelayEvent[]) => void = () => {};
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      query: async () => [],
      media: () => undefined,
      ...(activity && { activityApi: scripted.host }),
      readState: {
        decode: async (events: readonly RelayEvent[]) =>
          decodeReadState(events, viewer.secret),
        sign: async (intent: ReadStateSigning) =>
          signReadState(intent, viewer.secret),
        publish: async () => {},
      },
      subscribe(callbacks) {
        receive = callbacks.receive;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      ...(activity && {
        activityMode: "on" as const,
        activityStorage: memoryStorage(
          {
            v: 2,
            marker: "100.5",
            rows: [conversationRow("room", { unread: true })],
            totals: totals({ channel: 1 }),
          },
          { v: 1, carried: true, mutesMoved: true },
        ),
      }),
      readStateStorage: {
        capture: async () => structuredClone(journal),
        async update(change) {
          if (failing) throw new Error("Storage unavailable");
          journal = readJournal(change(journal), viewer.pubkey);
          return journal;
        },
        close() {},
      },
      readPublisherLock: async (_signal, work) => work(),
    },
  );
  stops.push(owner.dispose);
  const events = build(
    (content, at, tags) => message(alice, "room", content, at, tags),
    viewer.pubkey,
  );
  receive([
    roster(relay, "room", [viewer.pubkey], 10),
    metadata(relay, "room", "Room", 10, dm ? [["t", "dm"]] : []),
    ...events,
  ]);
  const { session } = owner;
  await session.unread.ensure();

  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const list = document.createElement("div");
  list.tabIndex = 0;
  document.body.append(list);
  list.focus();
  const box = new DOMRect(0, 0, 500, 500);
  vi.spyOn(list, "getClientRects").mockReturnValue([
    box,
  ] as unknown as DOMRectList);
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(box);
  vi.spyOn(list, "clientHeight", "get").mockReturnValue(500);
  vi.spyOn(list, "scrollHeight", "get").mockReturnValue(3000);
  return {
    /** Lays out rows in display order, each `[event, top, height]`, at the
     * list's end when `atEnd`. */
    show(
      rows: readonly (readonly [RelayEvent, number, number])[],
      atEnd = false,
    ) {
      list.scrollTop = atEnd ? 2500 : 0;
      list.replaceChildren(
        ...rows.map(([event, top, height]) => {
          const row = document.createElement("div");
          row.dataset.messageId = event.id;
          vi.spyOn(row, "getBoundingClientRect").mockReturnValue(
            new DOMRect(0, top, 400, height),
          );
          return row;
        }),
      );
      list.dispatchEvent(new Event("scroll"));
    },
    read: (
      latest: RelayEvent,
      props: {
        rootId?: string;
        catchUpMessageId?: string | null;
        publicMessageId?: string;
        startMessageId?: string | undefined;
        agentsOnly?: (id: string) => boolean;
        unmountedBelow?: (id: string) => boolean;
      } = {},
    ) => {
      const initialProps = {
        session,
        channelId: "room",
        scroller: { current: list },
        settled: { current: true },
        latestMessageId: latest.id,
        startMessageId: latest.id,
        ...props,
      };
      const view = renderHook(useReading, { initialProps });
      return {
        unmount: view.unmount,
        /** A newer latest message, in the same visit. */
        setLatest: ({ id }: RelayEvent) =>
          view.rerender({ ...initialProps, latestMessageId: id }),
      };
    },
    async dwell() {
      vi.advanceTimersToNextFrame();
      await vi.advanceTimersByTimeAsync(400);
    },
    unread: (event: RelayEvent) =>
      session.unread.attention("room", event.id).unread,
    viewing: (event: RelayEvent) =>
      session.unread.attention("room", event.id).viewing,
    /** The kinds of mark in each write to the relay, in order. A catch-up may
     * also mark through the newest message shown. */
    sent: () =>
      scripted
        .writes()
        .map(({ body }) =>
          [
            ...new Set(
              (body as { intents: { type: string }[] }).intents.map(
                ({ type }) => type,
              ),
            ),
          ].join(),
        ),
    session,
    relay: scripted,
    /** Changes rows on the relay, which focusing the window then reads. */
    relayChanges(rows: ReturnType<typeof threadRow>[]) {
      changed = rows;
      window.dispatchEvent(new Event("focus"));
    },
    events,
    /** Makes saves fail, or work again. */
    failSaves(fail: boolean) {
      failing = fail;
    },
    /** Delivers one more message. */
    arrive(content: string, at: number, tags?: string[][]) {
      const event = message(alice, "room", content, at, tags);
      receive([event]);
      return event;
    },
  };
}

it.each([
  { place: "a channel", dm: false },
  { place: "a DM", dm: true },
])(
  "in $place, a latest message shown from its start is read once it fills most of the view",
  async ({ dm }) => {
    const h = await setup((post) => [post("before", 11), post("tall", 12)], {
      dm,
    });
    const [before, tall] = h.events as [RelayEvent, RelayEvent];
    h.show([
      [before, -100, 400],
      [tall, 300, 1000],
    ]);
    h.read(tall);
    await h.dwell();
    expect(h.unread(tall)).toBe(true);
    h.show([
      [before, -360, 400],
      [tall, 40, 1000],
    ]);
    await h.dwell();
    expect(h.unread(tall)).toBe(false);
    expect(h.unread(before)).toBe(false);
    // Still viewed once read, and while a scroll waits for its frame, so an
    // alert for it follows the view. Rows ask while they render.
    expect(h.viewing(tall)).toBe(true);
    h.show([
      [before, -460, 400],
      [tall, -60, 1000],
    ]);
    const { result } = renderHook(() => h.viewing(tall));
    expect(result.current).toBe(true);
  },
);

it.each([
  { order: "its start, then its end", places: [40, -300, -500] },
  { order: "its end, then further up", places: [-500, -300, 40] },
])(
  "reading a tall message at $order sends one mark, and its end reads again for an unread mark made since",
  async ({ places }) => {
    const h = await setup((post) => [post("tall", 12)], { activity: true });
    const [tall] = h.events as [RelayEvent];
    // Each write echoes the channel's row: read, except for Mark as unread.
    for (const unread of [false, true, false, false])
      h.relay.write(
        applied(1, [conversationRow("room", { unread, preview: tall.id })]),
      );
    const pause = async (top: number) => {
      h.show([[tall, top, 1000]], top === -500);
      await h.dwell();
    };
    h.read(tall);
    for (const top of places) await pause(top);
    // The relay skips a read it was just told of.
    await vi.waitFor(() => expect(h.sent()).toEqual(["mark_through"]));
    await h.session.unread.markUnreadLocal({
      kind: "channel",
      channelId: "room",
    });
    await pause(-200);
    await vi.waitFor(() =>
      expect(h.sent()).toEqual(["mark_through", "mark_unread"]),
    );
    await pause(-500);
    await vi.waitFor(() =>
      expect(h.sent()).toEqual(["mark_through", "mark_unread", "mark_through"]),
    );
    // Marked unread on another device, which this one doesn't know yet: once
    // the last read is old, the end reads again.
    await vi.advanceTimersByTimeAsync(11_000);
    expect(h.unread(tall)).toBe(false);
    await pause(-300);
    expect(h.sent()).toHaveLength(3);
    await pause(-500);
    await vi.waitFor(() =>
      expect(h.sent()).toEqual([
        "mark_through",
        "mark_unread",
        "mark_through",
        "mark_through",
      ]),
    );
  },
);

it.each([
  { at: "its start", top: 40, atEnd: false, details: true, post: true },
  { at: "its end", top: -500, atEnd: true, details: true, post: true },
  // Only details show from their start.
  {
    at: "a plain one's end",
    top: -500,
    atEnd: true,
    details: false,
    post: true,
  },
  {
    at: "its start, with no post loaded",
    top: 40,
    atEnd: false,
    details: true,
    post: false,
  },
])(
  "a tall reply also sent to the channel is read at $at",
  async ({ top, atEnd, details, post: loaded }) => {
    const h = await setup((post, viewer) => {
      const root = post("root", 11);
      return [
        root,
        post("tall", 12, [
          ["e", root.id, "", "reply"],
          ["broadcast", "1"],
          ["p", viewer],
        ]),
      ];
    });
    const [root, tall] = h.events as [RelayEvent, RelayEvent];
    h.show(
      [...(loaded ? [[root, top - 100, 100] as const] : []), [tall, top, 1000]],
      atEnd,
    );
    h.read(tall, {
      catchUpMessageId: loaded ? root.id : null,
      startMessageId: details ? tall.id : undefined,
    });
    await h.dwell();
    expect(h.unread(tall)).toBe(false);
    expect(h.unread(root)).toBe(!loaded);
  },
);

it.each([
  { place: "a channel", dm: false, mounted: true },
  // A long thread mounts only the rows near the view.
  { place: "a channel", dm: false, mounted: false },
  // A DM reads everything through a message, so it waits for the end.
  { place: "a DM", dm: true, mounted: true },
])(
  "in $place's thread, a tall newest reply nested above another (mounted: $mounted) leaves the one below unread",
  async ({ dm, mounted }) => {
    const h = await setup(
      (post, viewer) => {
        const root = post("root", 11);
        const reply = (content: string, at: number, parent = root) =>
          post(content, at, [
            ["e", root.id, "", "root"],
            ["e", parent.id, "", "reply"],
            ["p", viewer],
          ]);
        const first = reply("first", 12);
        return [root, first, reply("below", 13), reply("tall", 14, first)];
      },
      { dm },
    );
    const [root, first, below, tall] = h.events as [
      RelayEvent,
      RelayEvent,
      RelayEvent,
      RelayEvent,
    ];
    h.show([
      [first, -60, 100],
      [tall, 40, 1000],
      ...(mounted ? [[below, 1040, 100] as const] : []),
    ]);
    let unmounted = !mounted;
    h.read(tall, { rootId: root.id, unmountedBelow: () => unmounted });
    await h.dwell();
    expect(h.unread(tall)).toBe(dm);
    expect(h.unread(below)).toBe(true);
    // Once nothing follows it, as when the branch below folds away, it catches up.
    unmounted = false;
    h.show([
      [first, -60, 100],
      [below, 40, 10],
      [tall, 50, 1000],
    ]);
    await h.dwell();
    expect(h.unread(tall)).toBe(false);
    expect(h.unread(below)).toBe(false);
  },
);

it("a thread marked unread after its tall reply is read stays so on the relay until the reader returns", async () => {
  const h = await setup(
    (post, viewer) => {
      const root = post("root", 11);
      return [
        root,
        post("tall", 12, [
          ["e", root.id, "", "reply"],
          ["p", viewer],
        ]),
      ];
    },
    { activity: true },
  );
  const [root, tall] = h.events as [RelayEvent, RelayEvent];
  for (let i = 0; i < 3; i++) h.relay.write(applied(1));
  h.show([[tall, 40, 1000]]);
  const visit = h.read(tall, { rootId: root.id });
  await h.dwell();
  await h.session.unread.markUnreadLocal({
    kind: "thread",
    channelId: "room",
    rootId: root.id,
  });
  for (const top of [-100, -300]) {
    h.show([[tall, top, 1000]]);
    await h.dwell();
  }
  await vi.waitFor(() =>
    expect(h.sent()).toEqual(["mark_through", "mark_unread"]),
  );
  visit.unmount();
  h.read(tall, { rootId: root.id });
  await h.dwell();
  await vi.waitFor(() =>
    expect(h.sent()).toEqual(["mark_through", "mark_unread", "mark_through"]),
  );
});

it.each([{ place: "a channel" }, { place: "a thread" }])(
  "a message marked unread in $place stays so on the relay for that visit, through a new message too",
  async ({ place }) => {
    const inThread = place === "a thread";
    const replyTo = (root: RelayEvent) =>
      inThread ? [["e", root.id, "", "reply"]] : [];
    const h = await setup(
      (post, viewer) => {
        const root = post("root", 11);
        return [root, post("first", 12, [...replyTo(root), ["p", viewer]])];
      },
      { activity: true },
    );
    const [root, first] = h.events as [RelayEvent, RelayEvent];
    const props = inThread ? { rootId: root.id } : {};
    for (let i = 0; i < 6; i++) h.relay.write(applied(1));
    h.show([[first, 400, 100]], true);
    const visit = h.read(first, props);
    await h.dwell();
    await vi.waitFor(() =>
      expect(h.sent()).toEqual(["mark_through", "mark_read"]),
    );
    const since = () => h.sent().slice(2);
    await h.session.unread.markUnreadLocal(
      { kind: "message", channelId: "room", messageId: first.id },
      props.rootId,
    );
    const next = h.arrive("next", 13, replyTo(root));
    visit.setLatest(next);
    h.show(
      [
        [first, 300, 100],
        [next, 400, 100],
      ],
      true,
    );
    await h.dwell();
    // Read here, but the relay is not told.
    expect(h.unread(next)).toBe(false);
    expect(h.unread(first)).toBe(true);
    expect(since()).toEqual(["mark_unread"]);
    visit.unmount();
    h.read(next, props);
    await h.dwell();
    await vi.waitFor(() => expect(since()).toContain("mark_through"));
    expect(h.unread(first)).toBe(false);
  },
);

it("a tall copied reply whose end showed too little of it is read once more of it does", async () => {
  const h = await setup((post) => {
    const root = post("root", 11);
    return [
      root,
      post("tall", 12, [
        ["e", root.id, "", "reply"],
        ["broadcast", "1"],
      ]),
    ];
  });
  const [root, tall] = h.events as [RelayEvent, RelayEvent];
  h.show([[tall, -850, 1000]], true);
  h.read(tall, { catchUpMessageId: root.id });
  await h.dwell();
  h.show([[tall, -500, 1000]]);
  await h.dwell();
  expect(h.unread(tall)).toBe(false);
});

it("a thread's end reads a tall nested reply once, and again only if the relay lists the thread unread", async () => {
  const h = await setup(
    (post, viewer) => {
      const root = post("root", 11);
      const parent = ["e", root.id, "", "reply"];
      return [
        root,
        post("below", 12, [parent]),
        post("tall", 13, [parent, ["p", viewer]]),
      ];
    },
    { activity: true },
  );
  const [root, below, tall] = h.events as [RelayEvent, RelayEvent, RelayEvent];
  // Each write echoes the thread's row, read.
  for (let i = 0; i < 3; i++)
    h.relay.write(applied(1, [threadRow(root.id, "room", { unread: false })]));
  const pause = async (atEnd: boolean) => {
    const top = atEnd ? -200 : -100;
    h.show(
      [
        [tall, top, 600],
        [below, top + 600, 80],
      ],
      atEnd,
    );
    await h.dwell();
  };
  h.read(tall, { rootId: root.id });
  for (const atEnd of [true, false, true]) await pause(atEnd);
  await vi.waitFor(() => expect(h.sent()).toEqual(["mark_through"]));
  // Another device marks the thread unread.
  h.relayChanges([threadRow(root.id, "room", { unread: true })]);
  await vi.waitFor(() =>
    expect(
      h.session.unread.snapshot({
        kind: "thread",
        channelId: "room",
        rootId: root.id,
      }).row?.observedCount,
    ).toBe(1),
  );
  await pause(true);
  await vi.waitFor(() =>
    expect(h.sent()).toEqual(["mark_through", "mark_through"]),
  );
});

it.each([{ place: "a channel" }, { place: "a thread" }])(
  "in $place, agent-only messages after a tall one don't keep it unread, or end an unread mark made since",
  async ({ place }) => {
    const thread = place === "a thread";
    const h = await setup(
      (post) => {
        const root = post("root", 11);
        const tags = thread ? [["e", root.id, "", "reply"]] : [];
        return [
          root,
          post("before", 12, tags),
          post("tall", 13, tags),
          post("for agents", 14, [...tags, ["audience", "agents"]]),
        ];
      },
      { activity: true },
    );
    const [root, before, tall, note] = h.events as [
      RelayEvent,
      RelayEvent,
      RelayEvent,
      RelayEvent,
    ];
    // Each write echoes the row: read, except for Mark as unread.
    for (const unread of [false, true, false])
      h.relay.write(
        applied(1, [
          thread
            ? threadRow(root.id, "room", { unread })
            : conversationRow("room", { unread }),
        ]),
      );
    const agents = [note];
    const props = {
      ...(thread && { rootId: root.id }),
      publicMessageId: tall.id,
      startMessageId: tall.id,
      agentsOnly: (id: string) => agents.some((row) => row.id === id),
    };
    const show = (top: number) =>
      h.show([
        [before, top - 100, 100],
        [tall, top, 1000],
        ...agents.map(
          (row, index) => [row, top + 1000 + index * 40, 40] as const,
        ),
      ]);
    show(40);
    const reader = h.read(note, props);
    await h.dwell();
    expect(h.unread(tall)).toBe(false);
    expect(h.unread(before)).toBe(false);
    // The catch-up, and the tall message read alone, may each write.
    await vi.waitFor(() => expect(h.sent()).toContain("mark_through"));
    await vi.advanceTimersByTimeAsync(1_000);
    const read = h.sent().length;
    expect(new Set(h.sent())).toEqual(new Set(["mark_through"]));
    await h.session.unread.markUnreadLocal(
      thread
        ? { kind: "thread", channelId: "room", rootId: root.id }
        : { kind: "channel", channelId: "room" },
    );
    const later = h.arrive("more for agents", 15, [
      ...(thread ? [["e", root.id, "", "reply"]] : []),
      ["audience", "agents"],
    ]);
    agents.push(later);
    reader.setLatest(later);
    show(-100);
    await h.dwell();
    await vi.waitFor(() =>
      expect(h.sent().slice(read)).toEqual(["mark_unread"]),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sent().slice(read)).toEqual(["mark_unread"]);
  },
);

it.each([
  { kind: "message", copied: false },
  { kind: "reply also sent to the channel", copied: true },
])(
  "a tall plain $kind is read and still viewed at the end, above an agent-only message",
  async ({ copied }) => {
    const h = await setup((post, viewer) => {
      const root = post("root", 11);
      return [
        root,
        post("tall", 12, [
          ["p", viewer],
          ...(copied
            ? [
                ["e", root.id, "", "reply"],
                ["broadcast", "1"],
              ]
            : []),
        ]),
        post("for agents", 13, [["audience", "agents"]]),
      ];
    });
    const [, tall, note] = h.events as [RelayEvent, RelayEvent, RelayEvent];
    const show = () =>
      h.show(
        [
          [tall, -540, 1000],
          [note, 460, 40],
        ],
        true,
      );
    show();
    // Only details show from their start.
    h.read(note, {
      publicMessageId: tall.id,
      startMessageId: undefined,
      agentsOnly: (id) => id === note.id,
    });
    await h.dwell();
    expect(h.unread(tall)).toBe(false);
    expect(h.viewing(tall)).toBe(true);
    // Before the next frame measures, too.
    show();
    expect(h.viewing(tall)).toBe(true);
  },
);

it.each([
  { after: "an end that showed too little of it", fail: false },
  { after: "an end that failed to save", fail: true },
])(
  "scrolling back up a tall message after $after leaves an unread mark made since",
  async ({ fail }) => {
    const h = await setup((post) => {
      const root = post("root", 11);
      return [
        root,
        post("tall", 12),
        post("for agents", 13, [["audience", "agents"]]),
      ];
    });
    const [, tall, note] = h.events as [RelayEvent, RelayEvent, RelayEvent];
    const pause = async (top: number, atEnd = false) => {
      h.show(
        [
          [tall, top, 1000],
          [note, top + 1000, 300],
        ],
        atEnd,
      );
      await h.dwell();
    };
    h.read(note, {
      publicMessageId: tall.id,
      startMessageId: tall.id,
      agentsOnly: (id) => id === note.id,
    });
    // With 300px of agent-only rows below, the end shows 200px of it.
    await pause(fail ? 40 : -800, !fail);
    expect(h.unread(tall)).toBe(false);
    const channel = { kind: "channel", channelId: "room" } as const;
    await h.session.unread.markUnreadLocal(channel);
    if (fail) {
      h.failSaves(true);
      await pause(-800, true);
      h.failSaves(false);
    }
    await pause(-300);
    await pause(-200);
    expect(h.session.unread.snapshot(channel).manual).not.toBe("none");
  },
);
