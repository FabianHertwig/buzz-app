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
   * the setting's own controls, or another window. Returns an unsubscribe.
   * Hears only its own setting: never subscribe to the device settings
   * from inside it. */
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

// The first segment starts with a letter; later ones may start with a digit,
// as plugin IDs' segments can (`example.2fa`).
const KEY = /^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_]*)+$/;

// A copy no caller can change, so `get(key).schema` can't loosen what `set`
// admits.
const frozen = (schema: SettingSchema): SettingSchema =>
  Object.freeze(
    schema.type === "string"
      ? { ...schema, enum: Object.freeze([...schema.enum]) }
      : { ...schema },
  );

/** Whether `schema` admits exactly `value`. */
const admits = (schema: SettingSchema, value: unknown) =>
  schema.type === "string"
    ? typeof value === "string" && schema.enum.includes(value)
    : schema.type === "boolean"
      ? typeof value === "boolean"
      : typeof value === "number" &&
        Number.isInteger(value) &&
        value >= schema.minimum &&
        value <= schema.maximum &&
        (value - schema.minimum) % schema.multipleOf === 0;

const report = (error: unknown) =>
  (globalThis.reportError ?? console.error)(error);
/** Calls a source's unsubscribe, reporting what it throws. */
const stopSafely = (stop: unknown) => {
  if (typeof stop !== "function") return;
  try {
    stop();
  } catch (error) {
    report(error);
  }
};

type Entry<K extends string = string> = Readonly<{
  definition: DeviceSetting<K>;
  schema: SettingSchema;
}>;

/** Settings added while the app runs, such as plugins' own. `entries` is the
 * current list, each made by `addedSetting` under a key no other entry or
 * definition holds, and `subscribe` calls back when it changes. */
export type AddedSettings = Readonly<{
  entries(): readonly DeviceSetting[];
  subscribe(listener: () => void): () => void;
}>;

/** A checked, frozen copy of an added setting, so its owner can't change what
 * `set` admits after adding it. Throws when any part is malformed. */
export function addedSetting(
  key: string,
  setting: Omit<DeviceSetting, "key" | "live">,
): DeviceSetting {
  if (!KEY.test(key)) throw new Error(`${key} is not a setting key`);
  const { description, applies, read, write, subscribe } = setting;
  const schema: unknown = setting.schema;
  if (typeof description !== "string" || !description.trim())
    throw new Error(`${key} needs a description`);
  if (applies !== undefined && typeof applies !== "string")
    throw new Error(`${key}: applies must be a string`);
  for (const [name, fn] of Object.entries({ read, write, subscribe }))
    if (typeof fn !== "function")
      throw new Error(`${key}: ${name} must be a function`);
  return Object.freeze({
    key,
    description,
    schema: checkedSchema(key, schema),
    ...(applies ? { applies } : {}),
    read,
    write,
    subscribe,
  });
}

function checkedSchema(key: string, schema: unknown): SettingSchema {
  const type =
    schema && typeof schema === "object"
      ? (schema as { type?: unknown }).type
      : undefined;
  if (type === "boolean") return Object.freeze({ type });
  if (type === "string") {
    const options = (schema as { enum?: unknown }).enum;
    const copy = Array.isArray(options) ? [...options] : [];
    if (
      !copy.length ||
      !copy.every((option) => typeof option === "string") ||
      new Set(copy).size !== copy.length
    )
      throw new Error(`${key}: a string schema needs distinct string options`);
    return Object.freeze({ type, enum: Object.freeze(copy as string[]) });
  }
  if (type === "integer") {
    const { minimum, maximum, multipleOf } = schema as Record<string, unknown>;
    if (
      !Number.isSafeInteger(minimum) ||
      !Number.isSafeInteger(maximum) ||
      !Number.isSafeInteger(multipleOf) ||
      (minimum as number) > (maximum as number) ||
      // Keeps the step check's subtraction exact.
      !Number.isSafeInteger((maximum as number) - (minimum as number)) ||
      (multipleOf as number) <= 0
    )
      throw new Error(
        `${key}: an integer schema needs integer minimum ≤ maximum within a safe span and a positive multipleOf`,
      );
    return Object.freeze({
      type,
      minimum: minimum as number,
      maximum: maximum as number,
      multipleOf: multipleOf as number,
    });
  }
  throw new Error(
    `${key}: schema type must be "string", "boolean" or "integer"`,
  );
}

/** The registry over `definitions`, and over `added` settings when given,
 * whose keys are plain strings. */
export function createDeviceSettings<const K extends string>(
  definitions: readonly DeviceSetting<K>[],
): DeviceSettings<K>;
export function createDeviceSettings<const K extends string>(
  definitions: readonly DeviceSetting<K>[],
  added: AddedSettings,
): DeviceSettings;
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
  // Added settings come checked and frozen from `addedSetting`. As a backstop,
  // one never replaces a definition here or an earlier one with its key.
  // Joins and re-deliveries in one synchronous task share one budget, renewed
  // after the task, so a plugin that adds a setting on every join, or feeds
  // its own changes back, synchronously, can't hang the window. Each round is
  // one pass over the sources, so the budget sits far above what plugins
  // starting together use (one round per registration). When it runs out,
  // the join and delivery left undone run once more in a later task; if that
  // runs out too, they wait for the next change.
  const JOIN_ROUNDS = 1000;
  let roundsLeft = JOIN_ROUNDS;
  let renewing = false;
  let owed = false;
  let recovering = false;
  // Set below: joins again and tells every subscriber.
  let recover = () => {};
  const spendRound = () => {
    if (!renewing) {
      renewing = true;
      queueMicrotask(() => {
        renewing = false;
        roundsLeft = JOIN_ROUNDS;
      });
    }
    if (roundsLeft-- > 0) return true;
    if (roundsLeft === -1) {
      report(
        new Error(
          `Buzz settings kept changing while joining their sources or telling subscribers; stopped after ${JOIN_ROUNDS} rounds`,
        ),
      );
      // A task later, not a microtask, so a plugin that never settles can't
      // keep the window from painting.
      if (!recovering && !owed) {
        owed = true;
        setTimeout(() => {
          owed = false;
          recovering = true;
          try {
            recover();
          } finally {
            recovering = false;
          }
        }, 0);
      }
    }
    return false;
  };
  const current = (): Map<string, Entry<K>> => {
    if (!added) return byKey;
    const all = new Map(byKey);
    for (const definition of added.entries())
      if (KEY.test(definition.key) && !all.has(definition.key))
        all.set(definition.key, {
          definition: definition as DeviceSetting<K>,
          schema: definition.schema,
        });
    return all;
  };
  const state = (entry: Entry<K>): SettingState<K> => {
    const { definition, schema } = entry;
    const { value, unsaved } = definition.read();
    // An added setting's owner is outside Buzz: report only what its schema
    // admits.
    if (!byKey.has(definition.key)) {
      if (!admits(schema, value))
        throw new Error(
          `${definition.key} read ${JSON.stringify(value)}, which its schema doesn't allow`,
        );
      if (unsaved != null && typeof unsaved !== "string")
        throw new Error(`${definition.key} read a malformed save state`);
    }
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
  // Every subscription shares one upstream subscription to each source,
  // held while any subscription is open, and hears a change through a
  // snapshot of the subscribers. A subscriber that replaces its subscription
  // during a change never joins a source again, so a source can't call it
  // back in the same change, and one added during a change hears the next.
  // `nested`: subscribed while a join ran, so by a source's own code, which
  // must end it when the source is stopped. Those alone don't keep the
  // sources joined, or a source that follows these settings would keep
  // itself joined forever.
  const subscribers = new Set<{ listener: () => void; nested: boolean }>();
  // Settings that share an owner share its subscribe: join each once, and
  // follow added settings as they come and go.
  const joined = new Map<DeviceSetting["subscribe"], unknown>();
  const core = new Set(
    [...byKey.values()].map(({ definition }) => definition.subscribe),
  );
  let open = false;
  let stopAdded: unknown;
  // Added settings can change while a join runs, when a source's listener
  // registers one, and a source can call back as it is joined: never join
  // inside a join, join again after, and tell subscribers only once the join
  // is done, so what they read then is what they will hear about.
  let joining = false;
  let stale = false;
  let untold = false;
  let dispatching = false;
  const close = () => {
    open = false;
    stale = false;
    untold = false;
    const stops = [stopAdded, ...joined.values()];
    stopAdded = undefined;
    joined.clear();
    for (const stop of stops) stopSafely(stop);
  };
  const closeIfIdle = () => {
    if (dispatching || joining || !open) return;
    for (const subscriber of subscribers) if (!subscriber.nested) return;
    close();
  };
  // A change made during a delivery is delivered again after it, once,
  // rather than nested inside it. Re-deliveries spend the join budget, so a
  // subscriber that feeds itself, such as a source that subscribes to these
  // settings with its own listener, stops with one report.
  let pending = false;
  const notify = () => {
    if (dispatching) {
      pending = true;
      return;
    }
    dispatching = true;
    try {
      do {
        pending = false;
        for (const subscriber of [...subscribers]) {
          if (!subscribers.has(subscriber)) continue;
          try {
            subscriber.listener();
          } catch (error) {
            report(error);
          }
        }
      } while (pending && spendRound());
    } finally {
      dispatching = false;
      pending = false;
    }
    closeIfIdle();
  };
  // Every callback handed to a source, so one handed back is recognised.
  const issued = new WeakSet<() => void>();
  const heard = () => {
    if (!open) return;
    if (joining) untold = true;
    else notify();
  };
  // The sources never close mid-join: `closeIfIdle` waits for it to end.
  const join = () => {
    const wanted = new Set(
      [...current().values()].map(({ definition }) => definition.subscribe),
    );
    for (const [subscribe, stop] of [...joined]) {
      if (!wanted.has(subscribe)) {
        joined.delete(subscribe);
        stopSafely(stop);
      }
    }
    for (const subscribe of wanted) {
      if (joined.has(subscribe)) continue;
      let stop: unknown;
      try {
        // Its own callback: two sources may share one listener set, and
        // one's unsubscribe must not remove the other's.
        const callback = () => heard();
        issued.add(callback);
        stop = subscribe(callback);
      } catch (error) {
        // Buzz's own settings must be heard: the subscriber learns at once.
        if (core.has(subscribe)) throw error;
        // A plugin's is left unjoined while that setting stays added.
        report(error);
      }
      joined.set(subscribe, stop);
    }
  };
  // `first`: the first subscription always joins once, so Buzz's own
  // settings are heard even when the budget is spent.
  const refresh = (first = false) => {
    joining = true;
    try {
      do {
        if (first) first = false;
        else if (!spendRound()) break;
        stale = false;
        join();
      } while (stale);
    } finally {
      joining = false;
    }
  };
  // Watched before the first join, so a setting added during it is joined.
  const onAdded = () => {
    if (!open) return;
    if (joining) {
      stale = true;
      untold = true;
      return;
    }
    try {
      refresh();
    } catch (error) {
      report(error);
    }
    untold = false;
    notify();
  };
  recover = () => {
    if (!open) return;
    try {
      refresh();
    } catch (error) {
      report(error);
    }
    notify();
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
          report(error);
          return [];
        }
      }),
    subscribe(listener: () => void): () => void {
      if (typeof listener !== "function")
        throw new TypeError("subscribe takes a function");
      // A source handing back one of the registry's own callbacks would only
      // feed every change to itself: the registry already tells everyone.
      if (issued.has(listener)) return () => {};
      const subscriber = { listener, nested: joining };
      if (!open) {
        open = true;
        stopAdded = added?.subscribe(onAdded);
        try {
          refresh(true);
        } catch (error) {
          close();
          throw error;
        }
      }
      subscribers.add(subscriber);
      // Subscribed from inside a join: the join tells everyone when done.
      // Changes made while it joined are told once the caller holds its
      // stop function, unless it has stopped by then.
      if (untold && !joining) {
        untold = false;
        queueMicrotask(() => {
          if (subscribers.has(subscriber)) notify();
        });
      }
      let live = true;
      return () => {
        if (!live) return;
        live = false;
        subscribers.delete(subscriber);
        closeIfIdle();
      };
    },
    get: (key: unknown) => state(find(key)),
    set(key: unknown, value: unknown): SettingState<K> {
      const entry = find(key);
      const { definition, schema } = entry;
      if (!admits(schema, value))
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

/** A plugin's own setting. Its key is the plugin's ID with each `-` made `_`,
 * then `.` and `id`: `id` "show_cards" in plugin `buzz.github` is
 * `buzz.github.show_cards`. Plugin IDs never hold `_`, so no two plugins'
 * keys meet. */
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
     * function is called. Throws when `id` or any other part is malformed,
     * the key is taken, or the plugin's ID is or overlaps one of Buzz's own
     * setting areas, such as `appearance`. Older hosts lack it: check before
     * calling.
     * Never register secrets, sign-in, grants or consent, spending, models or
     * anything destructive: every agent running here can change it. */
    register?(setting: PluginSetting): () => void;
  }>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Buzz's device settings to plugins: `list`, `get`, `set`, `subscribe`
     * and `register`. `set` throws on Buzz's settings unless the manifest
     * declares `host.deviceSettingWrites`, and on another plugin's unless it
     * declares `host.pluginSettingWrites`. Read with `ctx.reflect.get("deviceSettings")`
     * so older hosts return `undefined`, and check for `register`, which
     * older hosts lack. */
    deviceSettings?: PluginDeviceSettings;
  }
}
