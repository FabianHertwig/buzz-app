// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { RelaySession } from "../../features/relay/session";
import type { InboxItem, InboxSnapshot } from "../../features/relay/inbox";
import { useWaitingChannels } from "./SidebarUnreadsFirst";

function unreadStore() {
  let inbox: InboxSnapshot = {
    status: "ready",
    items: [],
    freshness: "observed",
  };
  const listeners = new Set<() => void>();
  return {
    unread: {
      inbox: () => inbox,
      subscribeInbox(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as RelaySession["unread"],
    set(waiting: readonly (string | Partial<InboxItem>)[]) {
      inbox = {
        ...inbox,
        items: waiting.map(
          (entry) =>
            (typeof entry === "string"
              ? { channelId: entry, unreadCount: 1 }
              : { unreadCount: 1, ...entry }) as InboxItem,
        ),
      };
      for (const listener of listeners) listener();
    },
  };
}

it("holds the open conversation after it's read, until it's muted", () => {
  const store = unreadStore();
  store.set(["a", "b"]);
  const { result, rerender } = renderHook(
    ({ muted }) => useWaitingChannels(store.unread, muted, "a"),
    { initialProps: { muted: [] as string[] } },
  );
  expect([...result.current]).toEqual(["a", "b"]);
  // Reading the open conversation doesn't pull it out from under you.
  act(() => store.set(["b"]));
  rerender({ muted: [] });
  expect(result.current.has("a")).toBe(true);
  // Muting it while it's open gives up its place.
  rerender({ muted: ["a"] });
  expect([...result.current]).toEqual(["b"]);
});

it("keeps the open conversation in place when a message arrives in it", () => {
  const store = unreadStore();
  store.set(["b"]);
  const { result } = renderHook(() =>
    useWaitingChannels(store.unread, [], "a"),
  );
  expect([...result.current]).toEqual(["b"]);
  // A message in the open conversation, before it's read, doesn't lift it.
  act(() => store.set(["a", "b"]));
  expect([...result.current]).toEqual(["b"]);
});

it("keeps muted channels with unread followed threads or mentions waiting, while quieting muted DMs", () => {
  const store = unreadStore();
  const mention = {
    channelId: "mention-room",
    unreadCount: 1,
    mentioned: true,
  } as InboxItem;
  store.set([
    {
      channelId: "thread-room",
      target: { kind: "thread", channelId: "thread-room", rootId: "root" },
      thread: true,
      unreadCount: 1,
    },
    {
      channelId: "mention-room",
      target: { kind: "message", channelId: "mention-room", messageId: "m1" },
      thread: false,
      mentioned: true,
      mention,
      unreadCount: 1,
    },
    {
      channelId: "dm-room",
      target: { kind: "channel", channelId: "dm-room" },
      thread: true,
      unreadCount: 2,
    },
  ]);
  const muted = ["thread-room", "mention-room", "dm-room"];
  const { result, rerender } = renderHook(
    ({ open }) => useWaitingChannels(store.unread, muted, open),
    { initialProps: { open: "thread-room" as string | undefined } },
  );
  expect([...result.current]).toEqual(["thread-room", "mention-room"]);
  // Reading the open muted channel's followed thread holds its place until you leave.
  act(() =>
    store.set([
      {
        channelId: "mention-room",
        target: { kind: "message", channelId: "mention-room", messageId: "m1" },
        thread: false,
        mentioned: true,
        mention,
        unreadCount: 1,
      },
    ]),
  );
  expect(result.current).toEqual(new Set(["mention-room", "thread-room"]));
  rerender({ open: "other" });
  expect([...result.current]).toEqual(["mention-room"]);
});
