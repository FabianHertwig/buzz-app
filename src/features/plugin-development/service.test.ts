import { Context } from "@deepseek-ai/cordis";
import { expect, it } from "vitest";
import type { PluginManager } from "../../plugins/manager";
import { bundledOwner } from "../../plugins/provenance";
import { PLUGIN_DEVELOPMENT, PluginDevelopmentService } from "./service";

it("hands plugin management only to the bundled Plugin development plugin", () => {
  const root = new Context();
  const manager = {} as PluginManager;
  new PluginDevelopmentService(root, () => manager);
  const bundled = (id: string) =>
    root.extend({ pluginOwner: bundledOwner({ id, revision: "bundled" }) });
  expect(bundled(PLUGIN_DEVELOPMENT).pluginDevelopment.plugins()).toBe(manager);
  expect(() => bundled("example.page").pluginDevelopment.plugins()).toThrow(
    /Plugin development/,
  );
  // An installed plugin claiming the id through ctx.extend is not bundled.
  const forged = root.extend({
    pluginOwner: { id: PLUGIN_DEVELOPMENT, revision: "bundled" },
  });
  expect(() => forged.pluginDevelopment.plugins()).toThrow(
    /Plugin development/,
  );
  expect(() => root.pluginDevelopment.plugins()).toThrow();
  // Nor can a plugin read the manager off the service.
  const service = forged.pluginDevelopment as unknown as Record<
    string,
    unknown
  >;
  expect(service.manager).toBeUndefined();
});
