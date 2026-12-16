import { expect, it } from "vitest";
import { conversationKindOf } from "./conversation-kind";

it("tells details policies a conversation's kind only once its type is known", () => {
  expect(conversationKindOf(undefined)).toBeUndefined();
  expect(conversationKindOf("solo")).toBe("solo");
  expect(conversationKindOf("dm")).toBe("dm");
  for (const type of ["stream", "forum", "system"] as const)
    expect(conversationKindOf(type)).toBe("channel");
});
