import { expect, it } from "vitest";
import {
  bestieConversationTarget,
  bestieDetailRoute,
  bestieDirectMessageTarget,
  bestieInlineRoute,
  bestieRoute,
} from "./routes";

const scope = {
  viewer: "c".repeat(64),
  communityOrigin: "https://community.example",
} as const;
const route = {
  channelId: "11111111-1111-4111-8111-111111111111",
  messageId: "a".repeat(64),
  threadRootId: "b".repeat(64),
};

it("parses an exact Bestie thread route and translates it through shared target validation", () => {
  expect(bestieRoute(route)).toEqual(route);
  expect(bestieConversationTarget(route, scope)).toEqual({
    version: 1,
    kind: "conversation",
    scope,
    channelId: route.channelId,
    messageId: route.messageId,
    threadRootId: route.threadRootId,
    messageLink: true,
  });
});

it.each([
  undefined,
  {},
  { messageId: route.messageId },
  { messageId: route.messageId, threadRootId: route.threadRootId },
  { ...route, channelId: "" },
  { ...route, channelId: "../another-channel" },
  { ...route, channelId: "a".repeat(257) },
  { ...route, extra: true },
  { ...route, messageId: "not-an-event" },
  { ...route, threadRootId: "A".repeat(64) },
])("rejects an invalid Bestie thread route: %j", (value) => {
  expect(bestieRoute(value)).toBeUndefined();
  expect(bestieConversationTarget(value, scope)).toBeUndefined();
});

it("enforces the shared detail target bounds (printable ASCII, max 4096 chars)", () => {
  const detail = {
    channelId: route.channelId,
    detail: `profile://${"a".repeat(64)}`,
    rootId: route.threadRootId,
  };
  expect(bestieDetailRoute(detail)).toEqual(detail);
  expect(bestieRoute(detail)).toBeUndefined();
  expect(bestieConversationTarget(detail, scope)).toEqual({
    version: 1,
    kind: "conversation",
    scope,
    channelId: route.channelId,
    detail: { target: detail.detail, rootId: detail.rootId },
  });
  expect(
    bestieDetailRoute({ ...detail, detail: "x".repeat(4096) }),
  ).toBeDefined();
  for (const invalid of [
    undefined,
    {},
    { ...detail, channelId: "../other" },
    { ...detail, detail: "" },
    { ...detail, detail: "profile://with space" },
    { ...detail, detail: "profile://non-ascii-\u00e9" },
    { ...detail, detail: "x".repeat(4097) },
    { ...detail, rootId: "invalid" },
    { ...detail, extra: true },
  ]) {
    expect(bestieDetailRoute(invalid)).toBeUndefined();
    expect(bestieConversationTarget(invalid, scope)).toBeUndefined();
  }
});

it("parses and translates an inline thread address that no other route reads", () => {
  const inline = { channelId: route.channelId, inline: route.threadRootId };
  expect(bestieInlineRoute(inline)).toEqual(inline);
  expect(bestieRoute(inline)).toBeUndefined();
  expect(bestieDetailRoute(inline)).toBeUndefined();
  expect(bestieConversationTarget(inline, scope)).toEqual({
    version: 1,
    kind: "conversation",
    scope,
    channelId: route.channelId,
    inline: route.threadRootId,
  });
  const atReply = { ...inline, inlineMessage: route.messageId };
  expect(bestieInlineRoute(atReply)).toEqual(atReply);
  expect(bestieConversationTarget(atReply, scope)).toEqual({
    version: 1,
    kind: "conversation",
    scope,
    channelId: route.channelId,
    inline: route.threadRootId,
    inlineMessage: route.messageId,
  });
  for (const invalid of [
    undefined,
    { channelId: route.channelId },
    { ...inline, channelId: "../other" },
    { ...inline, inline: "invalid" },
    { ...inline, inlineMessage: "invalid" },
    { ...inline, extra: true },
  ]) {
    expect(bestieInlineRoute(invalid)).toBeUndefined();
    expect(bestieConversationTarget(invalid, scope)).toBeUndefined();
  }
});

it("validates bare DM targets and rejects malformed scopes through parseOpenTarget", () => {
  expect(bestieDirectMessageTarget(route.channelId, scope)).toEqual({
    version: 1,
    kind: "conversation",
    scope,
    channelId: route.channelId,
  });
  expect(bestieDirectMessageTarget("../escape", scope)).toBeUndefined();
  expect(
    bestieConversationTarget(route, {
      viewer: "not-a-pubkey",
      communityOrigin: scope.communityOrigin,
    }),
  ).toBeUndefined();
});
