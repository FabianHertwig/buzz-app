import { Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import type { PluginManager } from "./manager";
import { bundledOwner } from "./provenance";
import {
  PLUGIN_REQUEST_REVIEWER,
  providePluginManagement,
  providePluginReviewHold,
} from "./review-access";

function setup() {
  const root = new Context();
  const manager = { name: "manager" } as unknown as PluginManager;
  const release = vi.fn();
  const hold = vi.fn(() => release);
  providePluginManagement(root, manager);
  providePluginReviewHold(root, hold);
  const as = async (id: string, bundled = true) => {
    let scope: Context | undefined;
    const owner = { id, revision: "bundled" };
    const fiber = root
      .extend({ pluginOwner: bundled ? bundledOwner(owner) : owner })
      .plugin({
        inject: ["pluginManagement", "pluginReviewHold"],
        apply: (ctx: Context) => {
          scope = ctx;
        },
      });
    await fiber.await();
    return scope as Context;
  };
  return { manager, hold, release, as };
}

it("gives the plugin manager and the review hold to the plugin request review", async () => {
  const { manager, hold, release, as } = setup();
  const ctx = await as(PLUGIN_REQUEST_REVIEWER);
  expect(ctx.pluginManagement.manager()).toBe(manager);
  expect(ctx.pluginReviewHold.hold()).toBe(release);
  expect(hold).toHaveBeenCalledOnce();
});

it.each([
  ["another bundled plugin", "example.browser", true],
  ["a plugin claiming the reviewer's id", PLUGIN_REQUEST_REVIEWER, false],
])(
  "refuses %s, which could otherwise install or delete plugins unreviewed",
  async (_, id, bundled) => {
    const { hold, as } = setup();
    const ctx = await as(id, bundled);
    expect(() => ctx.pluginManagement.manager()).toThrow(
      "Only plugin request reviews may change plugins",
    );
    expect(() => ctx.pluginReviewHold.hold()).toThrow(
      "Only plugin request reviews may change plugins",
    );
    expect(hold).not.toHaveBeenCalled();
  },
);
