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
  build: (post: (content: string, at: number) => RelayEvent) => RelayEvent[],
  { dm = false, activity = false } = {},
) {
  // A relay that serves `/buzz/v1`, in a build that takes unread from it.
  if (activity) vi.stubEnv("VITE_BUZZ_RELAY_V1_UNREAD", "on");
  // Before the session, so its clock is the test's too.
  vi.useFakeTimers();
  const scripted = scriptedRelay();
  const viewer = keypair(),
    relay = keypair(),
    alice = keypair();
  let journal: ReadJournal | undefined;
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
            v: 1,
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
          journal = readJournal(change(journal), viewer.pubkey);
          return journal;
        },
        close() {},
      },
      readPublisherLock: async (_signal, work) => work(),
    },
  );
  stops.push(owner.dispose);
  const events = build((content, at) => message(alice, "room", content, at));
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
    read: (latest: RelayEvent) =>
      renderHook(useReading, {
        initialProps: {
          session,
          channelId: "room",
          scroller: { current: list },
          settled: { current: true },
          latestMessageId: latest.id,
          startMessageId: latest.id,
        },
      }),
    async dwell() {
      vi.advanceTimersToNextFrame();
      await vi.advanceTimersByTimeAsync(400);
    },
    unread: (event: RelayEvent) =>
      session.unread.attention("room", event.id).unread,
    /** The kinds of mark sent to the relay, in order. */
    sent: () =>
      scripted
        .writes()
        .flatMap(
          ({ body }) => (body as { intents: { type: string }[] }).intents,
        )
        .map(({ type }) => type),
    session,
    relay: scripted,
    events,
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
