import { expect, it } from "vitest";
import {
  activityConversation,
  activityCount,
  type InboxItem,
  mutedNeedsYou,
  mutedNeedsYouChannels,
  needsYouChannels,
  nothingNeedsYou,
} from "./inbox";

const item = (fields: Partial<InboxItem>): InboxItem => ({
  id: "room:root",
  channelId: "room",
  target: { kind: "thread", channelId: "room", rootId: "root" },
  messageId: "root",
  latestMessageId: "root",
  messageIds: ["root"],
  authorId: "alice",
  preview: "",
  previewMentions: { content: "", mentions: [] },
  createdAt: 10,
  mentioned: false,
  messages: [],
  thread: true,
  unreadCount: 0,
  manual: false,
  readThrough: [],
  ...fields,
});
it("counts a channel as waiting only while one of its conversations is unread", () => {
  const unread = (items: InboxItem[]) =>
    needsYouChannels({ status: "ready", items, freshness: "observed" });
  // A read conversation lingers in Activity but leaves its channel's backlog alone.
  expect(unread([item({ unreadCount: 0, manual: false })])).toEqual(new Set());
  expect(unread([item({ unreadCount: 2 })])).toEqual(new Set(["room"]));
  expect(unread([item({ manual: true })])).toEqual(new Set(["room"]));
});

it("keeps followed threads and mentions through channel mute while quieting muted DMs and Solo timelines in the sidebar", () => {
  const muted = new Set(["thread-room", "mention-room", "dm-room", "solo"]);
  const followedThread = item({
    id: "thread-room:root",
    channelId: "thread-room",
    target: { kind: "thread", channelId: "thread-room", rootId: "root" },
    thread: true,
    unreadCount: 2,
  });
  const directMention = item({
    id: "mention-room:m1",
    channelId: "mention-room",
    target: { kind: "message", channelId: "mention-room", messageId: "m1" },
    thread: false,
    mentioned: true,
    unreadCount: 1,
  });
  const topLevelWithMention = item({
    ...directMention,
    mention: directMention,
  });
  // A DM whose row also contains a thread reply still targets its channel.
  const mutedDm = item({
    id: "dm-room:dm-room",
    channelId: "dm-room",
    target: { kind: "channel", channelId: "dm-room" },
    thread: true,
    unreadCount: 3,
  });
  const mutedSoloTimeline = item({
    id: "solo:solo",
    channelId: "solo",
    target: { kind: "message", channelId: "solo", messageId: "s1" },
    thread: false,
    timeline: true,
    unreadCount: 1,
  });

  // Activity keeps DMs, followed threads, and direct mentions; Solo timeline stays quiet.
  expect(activityConversation(followedThread, muted)).toBe(followedThread);
  expect(activityConversation(topLevelWithMention, muted)).toBe(directMention);
  expect(activityConversation(mutedDm, muted)).toBe(mutedDm);
  expect(activityConversation(mutedSoloTimeline, muted)).toBeUndefined();

  const snapshot = {
    status: "ready" as const,
    items: [followedThread, topLevelWithMention, mutedDm, mutedSoloTimeline],
    freshness: "observed" as const,
  };
  expect(activityCount(snapshot, muted)).toBe(3);

  // Sidebar muted cues surface followed threads and mentions, but keep muted DMs and Solo timelines quiet.
  expect(mutedNeedsYou(snapshot, "thread-room")).toEqual({
    waiting: true,
    count: 2,
  });
  expect(mutedNeedsYou(snapshot, "mention-room")).toEqual({
    waiting: true,
    count: 1,
  });
  expect(mutedNeedsYou(snapshot, "dm-room")).toBe(nothingNeedsYou);
  expect(mutedNeedsYou(snapshot, "solo")).toBe(nothingNeedsYou);
  expect(mutedNeedsYouChannels(snapshot)).toEqual(
    new Set(["thread-room", "mention-room"]),
  );
});
