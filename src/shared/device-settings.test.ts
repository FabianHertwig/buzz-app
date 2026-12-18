import { expect, it, vi } from "vitest";
import {
  addedSetting,
  createDeviceSettings,
  type DeviceSetting,
  type SettingValue,
} from "./device-settings";

function fake(overrides: Partial<DeviceSetting> = {}) {
  let value: SettingValue = "one";
  const write = vi.fn((next: SettingValue) => {
    value = next;
  });
  const setting: DeviceSetting = {
    key: "example.choice",
    description: "A choice.",
    schema: { type: "string", enum: ["one", "two"] },
    read: () => ({ value }),
    write,
    subscribe: () => () => {},
    ...overrides,
  };
  return { setting, write };
}
const size: DeviceSetting = {
  key: "example.size",
  description: "A size.",
  schema: { type: "integer", minimum: 80, maximum: 200, multipleOf: 10 },
  read: () => ({ value: 100 }),
  write: () => {},
  subscribe: () => () => {},
};

it("lists and gets each setting with its live value and saved state", () => {
  const { setting } = fake({
    applies: "Next time.",
    read: () => ({ value: "two", unsaved: "Not saved." }),
  });
  const settings = createDeviceSettings([setting, size]);
  expect(settings.list().map(({ key }) => key)).toEqual([
    "example.choice",
    "example.size",
  ]);
  expect(settings.get("example.choice")).toEqual({
    key: "example.choice",
    description: "A choice.",
    schema: { type: "string", enum: ["one", "two"] },
    applies: "Next time.",
    value: "two",
    saved: false,
    problem: "Not saved.",
  });
  expect(settings.get("example.size")).toMatchObject({
    value: 100,
    saved: true,
  });
  expect(settings.get("example.size")).not.toHaveProperty("problem");
});

it("names the settings there are when a key is unknown", () => {
  const settings = createDeviceSettings([fake().setting, size]);
  for (const key of ["example.missing", 3, undefined, "EXAMPLE.CHOICE"])
    expect(() => settings.get(key)).toThrow(
      "Settings: example.choice, example.size.",
    );
});

it("refuses keys that are malformed or used twice", () => {
  for (const key of ["choice", "Example.choice", "example.", "example.a-b"])
    expect(() => createDeviceSettings([fake({ key }).setting])).toThrow(
      /unique key/,
    );
  expect(() => createDeviceSettings([fake().setting, fake().setting])).toThrow(
    /unique key/,
  );
});

it("takes only exact values, without aliases, trimming, case or clamping", () => {
  const { setting, write } = fake();
  let current: SettingValue = 100;
  const sized = vi.fn((next: SettingValue) => {
    current = next;
  });
  const settings = createDeviceSettings([
    setting,
    { ...size, read: () => ({ value: current }), write: sized },
  ]);
  for (const value of ["Two", "two ", "", 2, null, undefined, ["two"]])
    expect(() => settings.set("example.choice", value)).toThrow(
      'example.choice takes "one", "two"',
    );
  for (const value of [79, 85, 210, 1.5, Number.NaN, Infinity, "100", true])
    expect(() => settings.set("example.size", value)).toThrow(
      "an integer from 80 to 200 in steps of 10",
    );
  expect(() => settings.set("example.missing", "two")).toThrow(
    /No Buzz setting/,
  );
  const flag = createDeviceSettings([
    {
      key: "example.flag",
      description: "A flag.",
      schema: { type: "boolean" },
      read: () => ({ value: current === 200 }),
      write: (next) => {
        current = next ? 200 : 100;
      },
      subscribe: () => () => {},
    },
  ]);
  for (const value of ["true", "on", 1, 0, null])
    expect(() => flag.set("example.flag", value)).toThrow(
      "example.flag takes true or false",
    );
  expect(write).not.toHaveBeenCalled();
  expect(sized).not.toHaveBeenCalled();
  expect(flag.set("example.flag", true).value).toBe(true);
  for (const value of [80, 90, 200])
    expect(settings.set("example.size", value).value).toBe(value);
});

it("writes through the owner's setter and answers with what it reads back", () => {
  const { setting, write } = fake();
  const settings = createDeviceSettings([setting]);
  expect(settings.set("example.choice", "two")).toMatchObject({
    value: "two",
    saved: true,
  });
  expect(write).toHaveBeenCalledExactlyOnceWith("two");
  expect(settings.get("example.choice").value).toBe("two");
});

it("reports a write the owner did not take, and one it could not save", () => {
  const ignored = fake({ write: () => {} }).setting;
  expect(() => createDeviceSettings([ignored]).set(ignored.key, "two")).toThrow(
    'example.choice did not change: it is "one".',
  );
  let value: SettingValue = "one";
  let unsaved: string | null = null;
  const failing = fake({
    read: () => ({ value, unsaved }),
    write: (next) => {
      value = next;
      unsaved = "Storage is full.";
    },
  }).setting;
  expect(createDeviceSettings([failing]).set(failing.key, "two")).toMatchObject(
    {
      value: "two",
      saved: false,
      problem: "Storage is full.",
    },
  );
});

it("changes nothing once the setting's owner has stopped", () => {
  const { setting, write } = fake({ live: () => false });
  expect(() => createDeviceSettings([setting]).set(setting.key, "two")).toThrow(
    "Buzz is closing; the setting was not changed.",
  );
  expect(write).not.toHaveBeenCalled();
});

it("joins each owner's subscribe once for every subscription, and stops it after the last", () => {
  const listeners = new Set<(...args: unknown[]) => void>();
  const shared = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const { setting } = fake({ subscribe: shared });
  const settings = createDeviceSettings([
    setting,
    { ...size, subscribe: shared },
  ]);
  const changed = vi.fn();
  const stop = settings.subscribe(changed);
  const again = settings.subscribe(changed);
  expect(shared).toHaveBeenCalledTimes(1);
  for (const listener of listeners) listener("from the owner");
  expect(changed).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenCalledWith();
  stop();
  expect(listeners.size).toBe(1);
  again();
  expect(listeners.size).toBe(0);
});

it("reports a listener that throws and still calls the rest", () => {
  const listeners = new Set<() => void>();
  const settings = createDeviceSettings([
    fake({
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }).setting,
  ]);
  const failure = new Error("plugin listener");
  const reported = vi.fn();
  vi.stubGlobal("reportError", reported);
  const after = vi.fn();
  settings.subscribe(() => {
    throw failure;
  });
  settings.subscribe(after);
  try {
    for (const listener of listeners) listener();
  } finally {
    vi.unstubAllGlobals();
  }
  expect(reported).toHaveBeenCalledExactlyOnceWith(failure);
  expect(after).toHaveBeenCalledOnce();
});

it("can't be loosened or replaced by a caller", () => {
  const { setting, write } = fake();
  const settings = createDeviceSettings([setting]);
  const { schema } = settings.get("example.choice");
  expect(() => {
    if (schema.type === "string") (schema.enum as string[]).push("three");
  }).toThrow(TypeError);
  expect(() => settings.set("example.choice", "three")).toThrow(
    'example.choice takes "one", "two"',
  );
  expect(write).not.toHaveBeenCalled();
  expect(() => {
    (settings as { set: unknown }).set = () => {};
  }).toThrow(TypeError);
});

it("follows added settings, stops each source once, and keeps throwing for its own", () => {
  const added = new Set<DeviceSetting>();
  const changes = new Set<() => void>();
  const source = {
    entries: () => [...added],
    subscribe: (listener: () => void) => {
      changes.add(listener);
      return () => void changes.delete(listener);
    },
  };
  const announce = () => {
    for (const listener of changes) listener();
  };
  const settings = createDeviceSettings([size], source);
  // A listener that unsubscribes while a source joins leaves nothing joined.
  const live = new Set<() => void>();
  const eager = addedSetting("example.eager", {
    ...fake().setting,
    subscribe: (listener) => {
      listener();
      live.add(listener);
      return () => void live.delete(listener);
    },
  });
  let stop = () => {};
  stop = settings.subscribe(() => stop());
  added.add(eager);
  announce();
  expect(live.size).toBe(0);
  expect(changes.size).toBe(0);

  // A throwing Buzz source still fails the subscription, with nothing left
  // joined.
  const deaf = createDeviceSettings(
    [
      {
        ...size,
        subscribe: () => {
          throw new Error("deaf");
        },
      },
    ],
    source,
  );
  expect(() => deaf.subscribe(() => {})).toThrow("deaf");
  expect(changes.size).toBe(0);
});

it("hears a setting added while it joins its sources", async () => {
  const added = new Set<DeviceSetting>();
  const changes = new Set<() => void>();
  const source = {
    entries: () => [...added],
    subscribe: (listener: () => void) => {
      changes.add(listener);
      return () => void changes.delete(listener);
    },
  };
  const announce = () => {
    for (const listener of changes) listener();
  };
  const listeners = new Map<string, Set<() => void>>();
  const setting = (key: string) => {
    const own = new Set<() => void>();
    listeners.set(key, own);
    return addedSetting(key, {
      ...fake().setting,
      subscribe: (listener) => {
        own.add(listener);
        return () => void own.delete(listener);
      },
    });
  };
  // A, as it is joined, calls back, adds B and changes B before B is joined.
  let settings: { set: (key: string, value: SettingValue) => unknown };
  added.add(
    addedSetting("example.a", {
      ...fake().setting,
      subscribe: (listener) => {
        listeners.set("example.a", new Set([listener]));
        listener();
        added.add(setting("example.b"));
        announce();
        settings.set("example.b", "two");
        return () => void listeners.get("example.a")?.clear();
      },
    }),
  );
  const created = createDeviceSettings([size], source);
  settings = created;
  let seen: unknown;
  // The listener is told once, after the join, and sees B's latest value.
  const heard = vi.fn(() => {
    seen = created.get("example.b").value;
  });
  const stop = created.subscribe(heard);
  // Told once the caller holds its stop function.
  expect(heard).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(seen).toBe("two");
  expect(heard).toHaveBeenCalledTimes(1);
  expect(listeners.get("example.a")?.size).toBe(1);
  expect(listeners.get("example.b")?.size).toBe(1);
  const before = heard.mock.calls.length;
  for (const listener of listeners.get("example.b") ?? []) listener();
  expect(heard).toHaveBeenCalledTimes(before + 1);
  stop();
  expect(listeners.get("example.a")?.size).toBe(0);
  expect(listeners.get("example.b")?.size).toBe(0);
  expect(changes.size).toBe(0);
});

it("tells the listener after joining when a source calls back and changes a later one first", async () => {
  // A and B are added in that order; A calls back as it is joined, then
  // changes B before B has a listener.
  let b: SettingValue = "one";
  let set = (_key: string, _value: SettingValue): unknown => undefined;
  const a = addedSetting("example.a", {
    ...fake().setting,
    subscribe: (listener) => {
      listener();
      set("example.b", "two");
      return () => {};
    },
  });
  const later = addedSetting("example.b", {
    ...fake().setting,
    read: () => ({ value: b }),
    write: (next) => {
      b = next;
    },
  });
  const settings = createDeviceSettings([size], {
    entries: () => [a, later],
    subscribe: () => () => {},
  });
  set = settings.set;
  const seen: unknown[] = [];
  const stop = settings.subscribe(() =>
    seen.push(settings.get("example.b").value),
  );
  expect(seen).toEqual([]);
  await Promise.resolve();
  expect(seen).toEqual(["two"]);
  stop();
});

it("stops joining, and reports it, when added settings never settle, across every subscription", async () => {
  const added: DeviceSetting[] = [];
  const changes = new Set<() => void>();
  const source = {
    entries: () => [...added],
    subscribe: (listener: () => void) => {
      changes.add(listener);
      return () => void changes.delete(listener);
    },
  };
  const announce = () => {
    for (const listener of [...changes]) listener();
  };
  const coreListeners = new Set<() => void>();
  const core: DeviceSetting = {
    ...size,
    subscribe: (listener) => {
      coreListeners.add(listener);
      return () => void coreListeners.delete(listener);
    },
  };
  const settings = createDeviceSettings([core], source);
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("reportError", undefined);
  // Two subscriptions, each joining the other's growing backlog.
  const stops = [settings.subscribe(() => {}), settings.subscribe(() => {})];
  // Every join of this source adds another with a fresh subscribe.
  const restless = (n: number): DeviceSetting =>
    addedSetting(`example.restless_${n}`, {
      ...fake().setting,
      subscribe: () => {
        added.push(restless(n + 1));
        announce();
        return () => {};
      },
    });
  added.push(restless(0));
  announce();
  expect(added.length).toBeLessThanOrEqual(1010);
  expect(
    reported.mock.calls.filter(([error]) =>
      String((error as Error)?.message).includes("1000 rounds"),
    ),
  ).toHaveLength(1);
  // Reopened with the budget spent, the first join still hears Buzz's own.
  for (const stop of stops.splice(0)) stop();
  expect(coreListeners.size).toBe(0);
  stops.push(settings.subscribe(() => {}));
  expect(coreListeners.size).toBe(1);
  // The budget comes back after the task: a setting added then is joined
  // and heard.
  added.length = 0;
  await Promise.resolve();
  const later = new Set<() => void>();
  added.push(
    addedSetting("example.later", {
      ...fake().setting,
      subscribe: (listener) => {
        later.add(listener);
        return () => void later.delete(listener);
      },
    }),
  );
  announce();
  expect(later.size).toBe(1);
  for (const stop of stops) stop();
  expect(later.size).toBe(0);
  vi.unstubAllGlobals();
  reported.mockRestore();
});

it("keeps sources joined once while a subscriber replaces its subscription mid-change", () => {
  const added = new Set<DeviceSetting>();
  const changes = new Set<() => void>();
  const settings = createDeviceSettings([size], {
    entries: () => [...added],
    subscribe: (listener: () => void) => {
      changes.add(listener);
      return () => void changes.delete(listener);
    },
  });
  const announce = () => {
    for (const listener of [...changes]) listener();
  };
  // A source that dispatches over its live Set, and one that calls back as
  // it is joined.
  const live = new Set<() => void>();
  let value: SettingValue = "one";
  added.add(
    addedSetting("example.live", {
      ...fake().setting,
      read: () => ({ value }),
      write: (next) => {
        value = next;
        for (const listener of live) listener();
      },
      subscribe: (listener) => {
        live.add(listener);
        return () => void live.delete(listener);
      },
    }),
  );
  const eager = new Set<() => void>();
  const eagerSetting = addedSetting("example.eager", {
    ...fake().setting,
    subscribe: (listener) => {
      eager.add(listener);
      listener();
      return () => void eager.delete(listener);
    },
  });
  // Replaces its subscription on every call, up to `limit` times, so a
  // regression fails rather than hangs.
  const replacing = (limit: number) => {
    const state = { calls: 0, stop: () => {} };
    const onChange = () => {
      state.calls += 1;
      if (state.calls > limit) return;
      state.stop();
      state.stop = settings.subscribe(onChange);
    };
    state.stop = settings.subscribe(onChange);
    return state;
  };

  // One write is one delivery, though the subscriber replaces itself.
  const writer = replacing(1);
  expect(live.size).toBe(1);
  settings.set("example.live", "two");
  expect(writer.calls).toBe(1);
  expect(live.size).toBe(1);
  writer.stop();
  expect(live.size).toBe(0);
  expect(changes.size).toBe(0);

  // A source that calls back as it is joined is joined once, and one
  // registration is one delivery.
  const joiner = replacing(2);
  added.add(eagerSetting);
  announce();
  expect(joiner.calls).toBe(1);
  expect(eager.size).toBe(1);
  joiner.stop();
  expect(eager.size).toBe(0);
  expect(live.size).toBe(0);
  expect(changes.size).toBe(0);
});

it("tells once after the join when a source subscribes to these settings as it is joined", async () => {
  const added = new Set<DeviceSetting>();
  let settings: ReturnType<typeof createDeviceSettings<"example.size">>;
  let b: SettingValue = "one";
  const later = addedSetting("example.b", {
    ...fake().setting,
    read: () => ({ value: b }),
    write: (next) => {
      b = next;
    },
  });
  // A follows the other settings, and changes B before B is joined.
  const follower = vi.fn();
  added.add(
    addedSetting("example.a", {
      ...fake().setting,
      subscribe: (listener) => {
        listener();
        const stop = settings.subscribe(follower);
        settings.set("example.b", "two");
        return stop;
      },
    }),
  );
  added.add(later);
  settings = createDeviceSettings([size], {
    entries: () => [...added],
    subscribe: () => () => {},
  });
  const seen: unknown[] = [];
  const stop = settings.subscribe(() =>
    seen.push(settings.get("example.b").value),
  );
  expect(seen).toEqual([]);
  await Promise.resolve();
  expect(seen).toEqual(["two"]);
  expect(follower).toHaveBeenCalledTimes(1);
  stop();
});

it.each([
  ["its own listener", false],
  ["a wrapper of its listener", true],
] as const)(
  "stops a source that subscribes to these settings with %s",
  async (_, wrapped) => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("reportError", undefined);
    let settings: ReturnType<typeof createDeviceSettings<"example.size">>;
    const choice = fake();
    const owners = new Set<() => void>();
    // Its subscribe hands the registry's listener back to the registry.
    const selfish = addedSetting("example.selfish", {
      ...choice.setting,
      write: (next) => {
        choice.setting.write(next);
        for (const listener of owners) listener();
      },
      subscribe: (listener) => {
        owners.add(listener);
        const stop = settings.subscribe(wrapped ? () => listener() : listener);
        return () => {
          owners.delete(listener);
          stop();
        };
      },
    });
    settings = createDeviceSettings([size], {
      entries: () => [selfish],
      subscribe: () => () => {},
    });
    const changed = vi.fn();
    const stop = settings.subscribe(changed);
    settings.set("example.selfish", "two");
    const rounds = reported.mock.calls.filter(([error]) =>
      String((error as Error)?.message).includes("1000 rounds"),
    );
    if (wrapped) {
      // Undetectable: the budget stops it, with one report.
      expect(changed.mock.calls.length).toBeLessThanOrEqual(1002);
      expect(rounds).toHaveLength(1);
    } else {
      // Its own listener is refused: one change, one delivery.
      expect(changed).toHaveBeenCalledTimes(1);
      expect(rounds).toHaveLength(0);
    }
    expect(
      reported.mock.calls.filter(([error]) => error instanceof RangeError),
    ).toHaveLength(0);
    stop();
    expect(owners.size).toBe(0);
    await Promise.resolve();
    vi.unstubAllGlobals();
    reported.mockRestore();
  },
);

it.each([
  ["before", true],
  ["after", false],
] as const)(
  "leaves nothing subscribed when a subscriber replaces itself and an eager source is added %s it",
  async (_, first) => {
    const added = new Set<DeviceSetting>();
    const changes = new Set<() => void>();
    const settings = createDeviceSettings([size], {
      entries: () => [...added],
      subscribe: (listener: () => void) => {
        changes.add(listener);
        return () => void changes.delete(listener);
      },
    });
    const eager = new Set<() => void>();
    let value: SettingValue = "one";
    const eagerSetting = addedSetting("example.eager", {
      ...fake().setting,
      read: () => ({ value }),
      write: (next) => {
        value = next;
        for (const listener of [...eager]) listener();
      },
      subscribe: (listener) => {
        eager.add(listener);
        listener();
        return () => void eager.delete(listener);
      },
    });
    // Replaces its subscription on each call, up to twice.
    let calls = 0;
    let stop = () => {};
    const onChange = () => {
      calls += 1;
      if (calls > 2) return;
      stop();
      stop = settings.subscribe(onChange);
    };
    if (first) added.add(eagerSetting);
    stop = settings.subscribe(onChange);
    if (!first) {
      added.add(eagerSetting);
      for (const listener of [...changes]) listener();
    }
    await Promise.resolve();
    expect(calls).toBe(1);
    stop();
    expect(eager.size).toBe(0);
    expect(changes.size).toBe(0);
    calls = 0;
    settings.set("example.eager", "two");
    expect(calls).toBe(0);
  },
);

it("keeps telling one setting's changes after another sharing its listener set goes", () => {
  const added = new Set<DeviceSetting>();
  const changes = new Set<() => void>();
  const settings = createDeviceSettings([size], {
    entries: () => [...added],
    subscribe: (listener: () => void) => {
      changes.add(listener);
      return () => void changes.delete(listener);
    },
  });
  const own = new Set<() => void>();
  const ownSubscribe = (listener: () => void) => {
    own.add(listener);
    return () => void own.delete(listener);
  };
  let value: SettingValue = "one";
  const first = addedSetting("example.first", {
    ...fake().setting,
    read: () => ({ value }),
    write: (next) => {
      value = next;
      for (const listener of [...own]) listener();
    },
    subscribe: ownSubscribe,
  });
  // A different subscribe over the same set.
  const second = addedSetting("example.second", {
    ...fake().setting,
    subscribe: (listener) => ownSubscribe(listener),
  });
  added.add(first);
  added.add(second);
  const changed = vi.fn();
  const stop = settings.subscribe(changed);
  expect(own.size).toBe(2);
  added.delete(second);
  for (const listener of [...changes]) listener();
  changed.mockClear();
  settings.set("example.first", "two");
  expect(changed).toHaveBeenCalledTimes(1);
  stop();
  expect(own.size).toBe(0);
});

it("finishes, a task later, the join and delivery a spent budget left undone", async () => {
  const added: DeviceSetting[] = [];
  const changes = new Set<() => void>();
  const settings = createDeviceSettings([size], {
    entries: () => [...added],
    subscribe: (listener: () => void) => {
      changes.add(listener);
      return () => void changes.delete(listener);
    },
  });
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("reportError", undefined);
  const joined = new Set<number>();
  // Adds another on each join, 1500 in all: more than one task's budget.
  const restless = (n: number): DeviceSetting =>
    addedSetting(`example.restless_${n}`, {
      ...fake().setting,
      subscribe: () => {
        joined.add(n);
        if (n < 1500) {
          added.push(restless(n + 1));
          for (const listener of [...changes]) listener();
        }
        return () => void joined.delete(n);
      },
    });
  const heard = vi.fn();
  const stop = settings.subscribe(heard);
  added.push(restless(0));
  for (const listener of [...changes]) listener();
  expect(joined.has(1500)).toBe(false);
  heard.mockClear();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(joined.has(1500)).toBe(true);
  expect(heard).toHaveBeenCalled();
  stop();
  expect(joined.size).toBe(0);
  vi.unstubAllGlobals();
  reported.mockRestore();
});

it("stops the sources once a join that ended the last subscription is done", () => {
  const added = new Set<DeviceSetting>();
  const changes = new Set<() => void>();
  const settings = createDeviceSettings([size], {
    entries: () => [...added],
    subscribe: (listener: () => void) => {
      changes.add(listener);
      return () => void changes.delete(listener);
    },
  });
  const live = new Set<() => void>();
  const setting = (key: string, quit = false) =>
    addedSetting(key, {
      ...fake().setting,
      subscribe: (listener) => {
        live.add(listener);
        // Its own code ends the only subscription as it is joined.
        if (quit) stop();
        return () => void live.delete(listener);
      },
    });
  added.add(setting("example.first"));
  const heard = vi.fn();
  const stop = settings.subscribe(heard);
  expect(live.size).toBe(1);
  // Joined after it, so the rest of the join still runs before closing.
  added.add(setting("example.quitter", true));
  added.add(setting("example.last"));
  for (const listener of [...changes]) listener();
  expect(heard).not.toHaveBeenCalled();
  expect(live.size).toBe(0);
  expect(changes.size).toBe(0);
});
