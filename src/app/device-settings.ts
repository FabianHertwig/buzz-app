import { type Context, Service } from "@deepseek-ai/cordis";
import {
  createContributions,
  createReservations,
} from "../plugins/contributions";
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
  type AddedSettings,
  addedSetting,
  createDeviceSettings,
  type DeviceSetting,
  type DeviceSettings,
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
const coreSettings = (appearance: Appearance) => [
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
];
/** Buzz's own settings alone, without plugins'. */
export const deviceSettings = (appearance: Appearance) =>
  createDeviceSettings(coreSettings(appearance));

/** The exact literal union of registered Buzz device setting keys. */
export type DeviceSettingKey = ReturnType<typeof coreSettings>[number]["key"];

/** A plugin's setting keys start with its ID, `-` made `_`. Plugin IDs hold
 * only lowercase letters, digits, `.` and `-`, so each area is one plugin's. */
const pluginArea = (pluginId: string) => pluginId.replaceAll("-", "_");
const SETTING_ID = /^[a-z][a-z0-9_]*$/;

/** Provides the registry to plugins as `deviceSettings`, with Buzz's own
 * settings and those plugins register. Through the service every plugin can
 * read and subscribe to Buzz's own settings and register its own; only one
 * whose runtime-issued owner carries the manifest's `host.deviceSettingWrites`
 * can `set`, and only Buzz's own. Other plugins' settings are never in the
 * service. Returns the service and the whole registry, plugins' settings
 * included, which agents' settings tools use. */
export function provideDeviceSettings(
  ctx: Context,
  appearance: Appearance,
): Readonly<{ service: PluginDeviceSettings; settings: DeviceSettings }> {
  // Registered with the plugin's scope and listed only while its revision is
  // the active one, like every other contribution.
  const contributions = createContributions<{
    id: string;
    definition: DeviceSetting;
  }>(ctx);
  // A key stays held while its registering scope lives, draining revisions
  // included; only the same plugin's next revision may hold it too.
  const reservations = createReservations();
  const definitions = coreSettings(appearance);
  const coreKeys = new Set<string>(definitions.map(({ key }) => key));
  const added: AddedSettings = {
    entries: () =>
      contributions.snapshot().map((contribution) => contribution.definition),
    subscribe: (listener) => contributions.subscribe(listener),
  };
  const settings = createDeviceSettings(definitions, added);
  // Plugins see and change only Buzz's own settings: the manifest grant and
  // install review cover those, not other plugins' preferences.
  const core = createDeviceSettings(definitions);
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
      return core.list();
    }
    get(key: unknown) {
      return core.get(key);
    }
    subscribe(listener: () => void) {
      return core.subscribe(listener);
    }
    set(key: unknown, value: unknown) {
      const owner = this.ctx.pluginOwner;
      if (!isIssuedOwner(owner) || owner?.deviceSettingWrites !== true)
        throw new Error(
          "Declare host.deviceSettingWrites in the plugin manifest to change Buzz settings",
        );
      return core.set(key, value);
    }
    register(setting: PluginSetting) {
      const owner = this.ctx.pluginOwner;
      // The runtime's own owner object, so the ID is the plugin's.
      if (!owner || !isIssuedOwner(owner))
        throw new Error("Only a plugin can register a setting");
      const id: unknown = setting?.id;
      if (typeof id !== "string" || !SETTING_ID.test(id))
        throw new Error(
          `Setting id ${JSON.stringify(id)} needs lowercase letters, digits and _, starting with a letter`,
        );
      const key = `${pluginArea(owner.id)}.${id}`;
      if (coreKeys.has(key) || reservations.held(this.ctx, key))
        throw new Error(`Buzz setting ${key} is taken`);
      const definition = addedSetting(key, setting);
      const remove = contributions.register(this.ctx, { id, definition });
      const release = reservations.reserve(this.ctx, key);
      return () => {
        remove();
        release();
      };
    }
  }
  Object.freeze(DeviceSettingsService.prototype);
  return Object.freeze({ service: new DeviceSettingsService(), settings });
}
