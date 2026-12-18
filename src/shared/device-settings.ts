// Buzz preferences on this device that agents can read and change. Each is
// defined by the feature or plugin that owns it and changes only through that
// owner's own setter, so the UI, storage and every window see the change as
// if the owner had made it.

export type SettingValue = string | number | boolean;
/** The exact values a setting takes: no aliases, case folding or clamping. */
export type SettingSchema =
  | Readonly<{ type: "string"; enum: readonly string[] }>
  | Readonly<{ type: "boolean" }>
  | Readonly<{
      type: "integer";
      minimum: number;
      maximum: number;
      multipleOf: number;
    }>;
export type DeviceSetting<K extends string = string> = Readonly<{
  /** Stable, `area.name`. */
  key: K;
  description: string;
  schema: SettingSchema;
  /** When a change takes effect, if not at once. */
  applies?: string;
  /** The live value, and why it is not saved on this device when it isn't. */
  read(): Readonly<{ value: SettingValue; unsaved?: string | null }>;
  /** Applies and saves `value`, which the schema has already admitted. */
  write(value: SettingValue): void;
  /** False once its owner has stopped, when a write would change nothing. */
  live?(): boolean;
  /** Calls `listener` after the value changes, from anywhere: this registry,
   * the setting's own controls, or another window. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
}>;
export type SettingState<K extends string = string> = Readonly<{
  key: K;
  description: string;
  schema: SettingSchema;
  applies?: string;
  value: SettingValue;
  saved: boolean;
  problem?: string;
}>;
export type DeviceSettings<K extends string = string> = Readonly<{
  list: () => SettingState<K>[];
  /** Calls `listener`, with no arguments, when any setting may have
   * changed; read the new values with `list` or `get`. Each call is its own
   * subscription, and a listener that throws is reported without stopping
   * the others. Returns an unsubscribe. */
  subscribe: (listener: () => void) => () => void;
  get: (key: unknown) => SettingState<K>;
  /** Sets `key` to `value` when it is exactly one of its values and reads
   * it back; throws otherwise, having changed nothing. Synchronous, so a
   * check just before it holds until it returns. */
  set: (key: unknown, value: unknown) => SettingState<K>;
}>;

const KEY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

// A copy no caller can change, so `get(key).schema` can't loosen what `set`
// admits.
const frozen = (schema: SettingSchema): SettingSchema =>
  Object.freeze(
    schema.type === "string"
      ? { ...schema, enum: Object.freeze([...schema.enum]) }
      : { ...schema },
  );

type Entry<K extends string = string> = Readonly<{
  definition: DeviceSetting<K>;
  schema: SettingSchema;
}>;

/** Settings added while the app runs, such as plugins' own. `entries` is the
 * current list and `subscribe` calls back when it changes. */
export type AddedSettings = Readonly<{
  entries(): readonly DeviceSetting[];
  subscribe(listener: () => void): () => void;
}>;

/** Whether `key` is a well-formed setting key, `area.name`. */
export const isSettingKey = (key: string) => KEY.test(key);

export function createDeviceSettings<const K extends string>(
  definitions: readonly DeviceSetting<K>[],
  added?: AddedSettings,
): DeviceSettings<K> {
  const byKey = new Map<string, Entry<K>>();
  for (const definition of definitions) {
    if (!KEY.test(definition.key) || byKey.has(definition.key))
      throw new Error(`Device setting ${definition.key} needs a unique key`);
    byKey.set(definition.key, {
      definition,
      schema: frozen(definition.schema),
    });
  }
  // An added setting never replaces one defined here or an earlier one with
  // its key, and its schema is frozen once, like the rest.
  const addedEntries = new WeakMap<DeviceSetting, Entry<K>>();
  const current = (): Map<string, Entry<K>> => {
    if (!added) return byKey;
    const all = new Map(byKey);
    for (const definition of added.entries()) {
      if (!KEY.test(definition.key) || all.has(definition.key)) continue;
      let entry = addedEntries.get(definition);
      if (!entry) {
        entry = {
          definition: definition as DeviceSetting<K>,
          schema: frozen(definition.schema),
        };
        addedEntries.set(definition, entry);
      }
      all.set(definition.key, entry);
    }
    return all;
  };
  const state = ({ definition, schema }: Entry<K>): SettingState<K> => {
    const { value, unsaved } = definition.read();
    return {
      key: definition.key,
      description: definition.description,
      schema,
      ...(definition.applies ? { applies: definition.applies } : {}),
      value,
      saved: !unsaved,
      ...(unsaved ? { problem: unsaved } : {}),
    };
  };
  const find = (key: unknown) => {
    const entries = current();
    const entry = typeof key === "string" ? entries.get(key) : undefined;
    if (!entry)
      throw new Error(
        `No Buzz setting ${JSON.stringify(key)}. Settings: ${[...entries.keys()].join(", ")}.`,
      );
    return entry;
  };
  // Frozen: plugins and agents share this one object.
  return Object.freeze({
    list: () =>
      [...current().values()].flatMap((entry) => {
        if (byKey.has(entry.definition.key)) return [state(entry)];
        // One added setting that fails to read leaves the rest listed.
        try {
          return [state(entry)];
        } catch (error) {
          (globalThis.reportError ?? console.error)(error);
          return [];
        }
      }),
    subscribe(listener: () => void): () => void {
      if (typeof listener !== "function")
        throw new TypeError("subscribe takes a function");
      let live = true;
      const call = () => {
        if (!live) return;
        try {
          listener();
        } catch (error) {
          (globalThis.reportError ?? console.error)(error);
        }
      };
      // Settings that share an owner share its subscribe: join each once,
      // and follow added settings as they come and go.
      const joined = new Map<DeviceSetting["subscribe"], () => void>();
      const join = () => {
        const wanted = new Set(
          [...current().values()].map(({ definition }) => definition.subscribe),
        );
        for (const [subscribe, stop] of joined)
          if (!wanted.has(subscribe)) {
            joined.delete(subscribe);
            stop();
          }
        for (const subscribe of wanted)
          if (!joined.has(subscribe))
            try {
              joined.set(subscribe, subscribe(call));
            } catch (error) {
              // Not retried until the added settings change again.
              joined.set(subscribe, () => {});
              (globalThis.reportError ?? console.error)(error);
            }
      };
      join();
      const stopAdded = added?.subscribe(() => {
        if (!live) return;
        join();
        call();
      });
      return () => {
        if (!live) return;
        live = false;
        stopAdded?.();
        const stops = [...joined.values()];
        joined.clear();
        for (const stop of stops) stop();
      };
    },
    get: (key: unknown) => state(find(key)),
    set(key: unknown, value: unknown): SettingState<K> {
      const entry = find(key);
      const { definition, schema } = entry;
      const ok =
        schema.type === "string"
          ? typeof value === "string" && schema.enum.includes(value)
          : schema.type === "boolean"
            ? typeof value === "boolean"
            : typeof value === "number" &&
              Number.isInteger(value) &&
              value >= schema.minimum &&
              value <= schema.maximum &&
              (value - schema.minimum) % schema.multipleOf === 0;
      if (!ok)
        throw new Error(
          `${definition.key} takes ${
            schema.type === "string"
              ? schema.enum.map((option) => JSON.stringify(option)).join(", ")
              : schema.type === "boolean"
                ? "true or false"
                : `an integer from ${schema.minimum} to ${schema.maximum} in steps of ${schema.multipleOf}`
          }, not ${JSON.stringify(value)}.`,
        );
      if (definition.live?.() === false)
        throw new Error("Buzz is closing; the setting was not changed.");
      definition.write(value as SettingValue);
      const after = state(entry);
      if (after.value !== value)
        throw new Error(
          `${definition.key} did not change: it is ${JSON.stringify(after.value)}.`,
        );
      return after;
    },
  });
}

/** A plugin's own setting. Its key is the plugin's ID with characters other
 * than letters, digits, `_` and `.` made `_`, then `.` and `id`: `id`
 * "show_cards" in plugin `buzz.github` is `buzz.github.show_cards`. */
export type PluginSetting = Readonly<
  Omit<DeviceSetting, "key" | "live"> & {
    /** Lowercase letters, digits and `_`, starting with a letter. */
    id: string;
  }
>;

/** The device settings as plugins see them: agents' `settings_list` shows
 * what `register` adds, and `settings_set` changes it, for as long as the
 * registering scope lives. */
export type PluginDeviceSettings = DeviceSettings &
  Readonly<{
    /** Adds the plugin's own setting until its scope ends or the returned
     * function is called. Throws when `id` isn't a valid name or the key is
     * taken. */
    register(setting: PluginSetting): () => void;
  }>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Buzz's device settings to plugins: `list`, `get`, `set`, `subscribe`
     * and `register`. `set` throws unless the manifest declares
     * `host.deviceSettingWrites`. Read with `ctx.reflect.get("deviceSettings")`
     * so older hosts return `undefined`, and check for `register`, which
     * older hosts lack. */
    deviceSettings?: PluginDeviceSettings;
  }
}
