// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useReading } from "./use-reading";
import type { RelayEvent } from "../relay/events";
import type { ReadStateSigning } from "../relay/read-state-host";
import { readJournal, type ReadJournal } from "../relay/read-state-storage";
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
});

/** A real unread session with one channel, and a focused 500px list. */
async function setup(
  build: (
    post: (content: string, at: number, tags?: string[][]) => RelayEvent,
    viewer: string,
  ) => RelayEvent[],
  dm = false,
) {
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

  vi.useFakeTimers();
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
    /** Lays out rows in display order, each `[event, top, height]`. */
    show(rows: readonly (readonly [RelayEvent, number, number])[]) {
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
    read: (latest: RelayEvent, rootId?: string) =>
      renderHook(useReading, {
        initialProps: {
          session,
          channelId: "room",
          rootId,
          scroller: { current: list },
          settled: { current: true },
          latestMessageId: latest.id,
        },
      }),
    async dwell() {
      vi.advanceTimersToNextFrame();
      await vi.advanceTimersByTimeAsync(400);
    },
    unread: (event: RelayEvent) =>
      session.unread.attention("room", event.id).unread,
    events,
  };
}

it("a latest message too tall to fit is read from its start, once it fills most of the view", async () => {
  const h = await setup((post) => [post("before", 11), post("tall", 12)]);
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
});

it.each([false, true])(
  "a tall nested reply leaves its unseen sibling unread (DM %s)",
  async (dm) => {
    const h = await setup((post, viewer) => {
      const root = post("root", 11);
      const reply = (content: string, at: number, parent = root) =>
        post(content, at, [
          ["e", root.id, "", "root"],
          ["e", parent.id, "", "reply"],
          ["p", viewer],
        ]);
      const first = reply("first", 12);
      return [root, first, reply("below", 13), reply("tall", 14, first)];
    }, dm);
    const [root, first, below, tall] = h.events as [
      RelayEvent,
      RelayEvent,
      RelayEvent,
      RelayEvent,
    ];
    h.show([
      [first, -60, 100],
      [tall, 40, 1000],
      [below, 1040, 100],
    ]);
    h.read(tall, root.id);
    await h.dwell();
    expect(h.unread(tall)).toBe(dm);
    expect(h.unread(below)).toBe(true);
  },
);
