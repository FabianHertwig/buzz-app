import { Service, symbols, type Context } from "@deepseek-ai/cordis";
import type { PluginManager } from "../../plugins/manager";
import { isBundledOwner } from "../../plugins/provenance";

/** The bundled plugin whose agent tools manage plugins. */
export const PLUGIN_DEVELOPMENT = "buzz.plugin-development";

declare module "@deepseek-ai/cordis" {
  interface Context {
    pluginDevelopment: PluginDevelopmentService;
  }
}

/** Each service's plugin manager. Not a field: cordis hands plugins a proxy
 * that reads any data property, and the manager installs, enables and removes
 * plugins. Not `#private` either: methods a plugin calls run with cordis's
 * proxy as `this`. */
const managers = new WeakMap<object, () => PluginManager>();
const managerOf = (service: object): (() => PluginManager) => {
  const self =
    (Reflect.get(service, symbols.original) as object | undefined) ?? service;
  const manager = managers.get(self);
  if (!manager) throw new Error("This service has no plugin manager");
  return manager;
};

/** Plugin management for the bundled Plugin development plugin only. The
 * caller's owner must be the one the runtime marked bundled (provenance.ts),
 * so an installed plugin cannot take it over by claiming the id through
 * `ctx.extend`. */
export class PluginDevelopmentService extends Service {
  constructor(ctx: Context, manager: () => PluginManager) {
    super(ctx, "pluginDevelopment");
    managers.set(this, manager);
  }

  plugins(): PluginManager {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isBundledOwner(owner) || owner.id !== PLUGIN_DEVELOPMENT)
      throw new Error("Only Buzz's Plugin development plugin manages plugins.");
    return managerOf(this)();
  }
}
