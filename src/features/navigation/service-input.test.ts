// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { afterEach, expect, it } from "vitest";
import { provideRelay } from "../relay/service";
import { provideNavigation, type PresentationOwner } from "./service";

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
});
const owner: PresentationOwner = {
  valid: () => true,
  subscribe: () => () => {},
};
const page = (pageId: string) =>
  ({ version: 1, kind: "page", pluginId: "test.page", pageId }) as const;

it("input marks the opening on screen interrupted, never one it starts", async () => {
  const ctx = new Context();
  contexts.push(ctx);
  const host = provideNavigation(ctx, window);
  host.attach();
  const relay = provideRelay(ctx);
  const nav = host.navigation;
  const current = () => host.request(nav.snapshot().attempt, owner).request;

  void nav.open(page("first"), { focus: "composer" });
  const first = current();
  const bound = first.forSession(relay, relay.snapshot());
  expect(bound.interrupted).toBe(false);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
  expect(first.interrupted).toBe(true);
  expect(bound.interrupted).toBe(true);
  // Normalizing the opening's target keeps it the same opening.
  expect(bound.resolve(page("resolved"))).toBe(true);
  expect(current().interrupted).toBe(true);

  // A click that starts the next opening lands before it begins.
  document.dispatchEvent(new Event("pointerdown"));
  void nav.open(page("second"), { focus: "composer" });
  expect(current().interrupted).toBe(false);
  document.dispatchEvent(new Event("pointerdown"));
  expect(current().interrupted).toBe(true);

  void nav.open(page("third"), { focus: "composer" });
  const third = current();
  await ctx.fiber.dispose();
  contexts.length = 0;
  document.dispatchEvent(new Event("pointerdown"));
  expect(third.interrupted).toBe(false);
});
