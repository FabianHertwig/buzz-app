import { expect, it } from "vitest";
import { bestieRoute, bestieDetailRoute, bestieInlineRoute } from "./routes";

const route = {
  channelId: "11111111-1111-4111-8111-111111111111",
  messageId: "a".repeat(64),
  threadRootId: "b".repeat(64),
};

it("accepts an exact Bestie thread route", () => {
  const target = route;
  expect(bestieRoute(target)).toEqual(route);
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
])("rejects an invalid Bestie thread route", (value) => {
  expect(bestieRoute(value)).toBeUndefined();
});

it("accepts a panel address without accepting malformed detail routes", () => {
  const detail = {
    channelId: route.channelId,
    detail: `profile://${"a".repeat(64)}`,
    rootId: route.threadRootId,
  };
  const target = detail;
  expect(bestieDetailRoute(target)).toEqual(detail);
  expect(bestieRoute(target)).toBeUndefined();
  for (const invalid of [
    undefined,
    {},
    { ...detail, channelId: "../other" },
    { ...detail, detail: "" },
    { ...detail, detail: "a b" },
    { ...detail, detail: "x".repeat(4097) },
    { ...detail, rootId: "invalid" },
    { ...detail, extra: true },
  ]) {
    expect(bestieDetailRoute(invalid)).toBeUndefined();
  }
});

it("accepts an inline thread address that no other route reads", () => {
  const inline = { channelId: route.channelId, inline: route.threadRootId };
  const target = inline;
  expect(bestieInlineRoute(target)).toEqual(inline);
  expect(bestieRoute(target)).toBeUndefined();
  expect(bestieDetailRoute(target)).toBeUndefined();
  // A reply the address named stays with it.
  const atReply = { ...inline, inlineMessage: route.messageId };
  expect(bestieInlineRoute(atReply)).toEqual(atReply);
  for (const invalid of [
    undefined,
    { channelId: route.channelId },
    { ...inline, channelId: "../other" },
    { ...inline, inline: "invalid" },
    { ...inline, inlineMessage: "invalid" },
    { ...inline, extra: true },
  ]) {
    expect(bestieInlineRoute(invalid)).toBeUndefined();
  }
});
