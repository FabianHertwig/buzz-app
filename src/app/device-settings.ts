import { type Context, Service } from "@deepseek-ai/cordis";
import { createContributions } from "../plugins/contributions";
import { isIssuedOwner } from "../plugins/provenance";
import { autocorrectSetting } from "../features/messages/autocorrect-preference";
import { markdownAsTypedSetting } from "../features/messages/markdown-input-preference";
import { emoticonSetting } from "../features/messages/emoticon-preference";
import { detailsDisplaySetting } from "../features/messages/details-preference";
import { followUpBehaviorSetting } from "../features/messages/follow-up-preference";
import { rememberAgentsSetting } from "../features/messages/mention-preferences";
import { smoothWheelSetting } from "../features/messages/smooth-wheel-preference";
import { animateAvatarsSetting } from "../features/profiles/animate-avatars-preference";
import { threadPlacementSetting } from "../features/messages/thread-preferences";
import { messageSortSetting } from "../features/search/message-sort-preference";
import { unreadFirstSetting } from "../features/search/unread-first-preference";
import { namePreferenceSetting } from "../features/profiles/name-preference";
import { clockSettings } from "../shared/clock-preference";
import {
  createDeviceSettings,
  type AddedSettings,
  type DeviceSetting,
  type DeviceSettings,
  isSettingKey,
  type PluginDeviceSettings,
  type PluginSetting,
} from "../shared/device-settings";
import type { Appearance } from "../shared/theme/service";
import { appearanceSettings } from "../shared/theme/settings";

// The Buzz settings every agent running here can read and change. Each feature
// owns its definitions; add one here to offer it through the settings tools.
// Plugins add their own through `deviceSettings.register`. Settings with no
// synchronous setter, such as notifications and keep-awake, aren't here yet.
// Keep out secrets, sign-in, grants and consent, spending, models and anything
// destructive.
export const deviceSettings = (appearance: Appearance, added?: AddedSettings) =>
  createDeviceSettings(
    [
      ...appearanceSettings(appearance),
      animateAvatarsSetting,
      ...clockSettings,
      namePreferenceSetting,
      threadPlacementSetting,
      detailsDisplaySetting,
      followUpBehaviorSetting,
      autocorrectSetting,
      markdownAsTypedSetting,
      emoticonSetting,
      smoothWheelSetting,
      rememberAgentsSetting,
      unreadFirstSetting,
      messageSortSetting,
    ],
    added,
  );

/** The exact literal union of registered Buzz device setting keys. */
export type DeviceSettingKey = ReturnType<
  ReturnType<typeof deviceSettings>["list"]
>[number]["key"];

/** A plugin's setting keys start with its ID, made a valid key area. */
const pluginArea = (pluginId: string) =>
  pluginId.toLowerCase().replace(/[^a-z0-9_.]/g, "_");
const SETTING_ID = /^[a-z][a-z0-9_]*$/;

/** Provides the registry to plugins as `deviceSettings`, with the settings in
 * `core` and those plugins register. Every plugin can read, subscribe and
 * register its own; only one whose runtime-issued owner carries the
 * manifest's `host.deviceSettingWrites` can `set`. Returns the service and the
 * whole registry, which agents' settings tools use. */
export function provideDeviceSettings(
  ctx: Context,
  core: (added: AddedSettings) => DeviceSettings,
): Readonly<{ service: PluginDeviceSettings; settings: DeviceSettings }> {
  // Registered with the plugin's scope and listed only while its revision is
  // the active one, like every other contribution.
  const contributions = createContributions<
    PluginSetting & { definition: DeviceSetting }
  >(ctx);
  const added: AddedSettings = {
    entries: () =>
      contributions.snapshot().map((contribution) => contribution.definition),
    subscribe: (listener) => contributions.subscribe(listener),
  };
  const settings = core(added);
  // The registry stays in this closure: cordis hands plugins a proxy that
  // reads any data property, private ones included.
  class DeviceSettingsService extends Service implements PluginDeviceSettings {
    constructor() {
      super(ctx, "deviceSettings");
      // Frozen, so no plugin can replace a method for the others. cordis's
      // proxy answers `ctx` with the caller's scope, which a frozen data
      // property would forbid, so `ctx` becomes an accessor first.
      Object.defineProperty(this, "ctx", { get: () => ctx });
      Object.freeze(this);
    }
    // Methods, not fields, so `this.ctx` is the calling plugin's scope.
    list() {
      return settings.list();
    }
    get(key: unknown) {
      return settings.get(key);
    }
    subscribe(listener: () => void) {
      return settings.subscribe(listener);
    }
    set(key: unknown, value: unknown) {
      const owner = this.ctx.pluginOwner;
      if (!isIssuedOwner(owner) || owner?.deviceSettingWrites !== true)
        throw new Error(
          "Declare host.deviceSettingWrites in the plugin manifest to change Buzz settings",
        );
      return settings.set(key, value);
    }
    register(setting: PluginSetting) {
      const owner = this.ctx.pluginOwner;
      if (!owner) throw new Error("Only a plugin can register a setting");
      const id = setting?.id;
      if (typeof id !== "string" || !SETTING_ID.test(id))
        throw new Error(
          `Setting id ${JSON.stringify(id)} needs lowercase letters, digits and _, starting with a letter`,
        );
      const key = `${pluginArea(owner.id)}.${id}`;
      if (!isSettingKey(key))
        throw new Error(`Plugin ${owner.id} can't name settings: ${key}`);
      // Another plugin whose ID makes the same area can't take it over.
      if (
        settings.list().some((state) => state.key === key) &&
        !contributions
          .snapshot()
          .some(
            (entry) =>
              entry.pluginId === owner.id && entry.definition.key === key,
          )
      )
        throw new Error(`Buzz setting ${key} is taken`);
      const { description, schema, applies, read, write, subscribe } = setting;
      const definition: DeviceSetting = Object.freeze({
        key,
        description,
        schema,
        ...(applies ? { applies } : {}),
        read,
        write,
        subscribe,
      });
      return contributions.register(this.ctx, {
        ...setting,
        definition,
      });
    }
  }
  Object.freeze(DeviceSettingsService.prototype);
  return Object.freeze({ service: new DeviceSettingsService(), settings });
}
