// @vitest-environment jsdom
import { type Context as CordisContext, Context } from "@deepseek-ai/cordis";
import "@testing-library/jest-dom/vitest";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { newAvatarPlay } from "../features/profiles/avatar-play";
import { stubAnimationPlays } from "../features/profiles/avatar-animation-testing";
import { useAvatarAnimation } from "../features/profiles/use-avatar-preview";
import { ToastProvider } from "../shared/design-system/ui/Toast";
import { AppearanceSettings } from "./AppearanceSettings";
import { PluginRuntime } from "../plugins/runtime";
import type { PluginInfo } from "../plugins/types";
import { createAppearance } from "../shared/theme/service";
import {
  type DeviceSettingKey,
  deviceSettings,
  provideDeviceSettings,
} from "./device-settings";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** Sets `key` to `value` as an agent's settings_set would. */
const set = (
  settings: ReturnType<typeof deviceSettings>,
  key: string,
  value: unknown,
) => settings.set(key, value);

it("offers appearance, clock, names and the message and agent preferences, and nothing else", () => {
  const appearance = createAppearance(window);
  const expected = [
    { key: "appearance.mode", value: "system", saved: true },
    { key: "appearance.interface_size", value: 100, saved: true },
    { key: "appearance.accent", value: "citrus", saved: true },
    { key: "appearance.vibe", value: "low", saved: true },
    { key: "appearance.message_width", value: "narrow", saved: true },
    { key: "conversations.message_density", value: "default", saved: true },
    {
      key: "conversations.profile_picture_size",
      value: "small",
      saved: true,
    },
    { key: "appearance.animate_avatars", value: true, saved: true },
    { key: "clock.hour_cycle", value: "system", saved: true },
    { key: "clock.seconds", value: false, saved: true },
    { key: "clock.message_timestamps", value: "show", saved: true },
    { key: "clock.local_time_details", value: true, saved: true },
    { key: "people.show_by", value: "username", saved: true },
    { key: "conversations.thread_placement", value: "inline", saved: true },

    {
      key: "conversations.latest_agent_message",
      value: "open",
      saved: true,
    },
    {
      key: "conversations.follow_up_behavior",
      value: "immediate",
      saved: true,
    },
    { key: "conversations.autocorrect", value: false, saved: true },
    { key: "conversations.disable_live_formatting", value: false, saved: true },
    { key: "conversations.convert_emoticons", value: true, saved: true },
    { key: "conversations.smooth_mouse_wheel", value: true, saved: true },
    { key: "agents.remember_mentioned", value: true, saved: true },
    { key: "search.unread_first", value: true, saved: true },
    { key: "search.message_sort", value: "relevance", saved: true },
  ] as const;
  type ExpectedKey = (typeof expected)[number]["key"];
  // Keep DeviceSettingKey narrowed to the exact literal union, never `string`.
  type AssertNever<T extends never> = T;
  type _NoExtraKeys = AssertNever<Exclude<DeviceSettingKey, ExpectedKey>>;
  type _NoMissingKeys = AssertNever<Exclude<ExpectedKey, DeviceSettingKey>>;
  const _checked: [_NoExtraKeys?, _NoMissingKeys?] = [];
  void _checked;
  expect(
    deviceSettings(appearance)
      .list()
      .map(({ key, value, saved }) => ({ key, value, saved })),
  ).toEqual(expected);
  appearance.dispose();
});

it("changes appearance as its own controls do: live, saved and announced", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const listener = vi.fn();
  appearance.subscribe(listener);
  expect(set(settings, "appearance.mode", "dark")).toMatchObject({
    value: "dark",
    saved: true,
  });
  expect(document.documentElement.dataset.colorMode).toBe("dark");
  expect(set(settings, "appearance.interface_size", 120).value).toBe(120);
  expect(
    document.documentElement.style.getPropertyValue("--buzz-text-scale"),
  ).toBe("1.2");
  expect(set(settings, "appearance.accent", "cobalt").value).toBe("cobalt");
  expect(set(settings, "appearance.vibe", "high").value).toBe("high");
  expect(set(settings, "conversations.message_density", "compact").value).toBe(
    "compact",
  );
  expect(document.documentElement.dataset.messageDensity).toBe("compact");
  expect(
    set(settings, "conversations.profile_picture_size", "large").value,
  ).toBe("large");
  expect(document.documentElement.dataset.messageAvatarSize).toBe("large");
  expect(listener).toHaveBeenCalledTimes(6);
  appearance.dispose();
  // Another window, or the next launch, reads what was saved.
  const next = createAppearance(window);
  expect(
    deviceSettings(next)
      .list()
      .slice(0, 7)
      .map(({ value }) => value),
  ).toEqual(["dark", 120, "cobalt", "high", "narrow", "compact", "large"]);
  next.dispose();
});

it("refuses an accent's legacy alias rather than mapping it", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  for (const value of ["flame", "gray", "Cobalt"])
    expect(() => set(settings, "appearance.accent", value)).toThrow(
      /appearance.accent takes/,
    );
  expect(appearance.snapshot().accent).toBe("citrus");
  appearance.dispose();
});

it("answers saved false with the owner's reason when storage refuses", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  expect(set(settings, "appearance.mode", "dark")).toMatchObject({
    value: "dark",
    saved: false,
    problem: expect.stringMatching(/could not be saved/),
  });
  expect(set(settings, "conversations.thread_placement", "main")).toEqual(
    expect.objectContaining({
      value: "main",
      saved: false,
      problem: expect.stringMatching(/could not be saved/),
    }),
  );
  vi.mocked(Storage.prototype.setItem).mockRestore();
  expect(set(settings, "conversations.thread_placement", "side").saved).toBe(
    true,
  );
  appearance.dispose();
});

it("changes nothing after the appearance it was made with is disposed", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  appearance.dispose();
  expect(() => set(settings, "appearance.mode", "dark")).toThrow(
    "Buzz is closing",
  );
  expect(localStorage.length).toBe(0);
});

it("moves new threads, saved and announced to open settings screens", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const changed = vi.fn();
  window.addEventListener("buzz-thread-placement-changed", changed);
  expect(set(settings, "conversations.thread_placement", "main")).toEqual({
    key: "conversations.thread_placement",
    description: expect.any(String),
    schema: { type: "string", enum: ["side", "main", "inline"] },
    applies: expect.stringMatching(/New openings only/),
    value: "main",
    saved: true,
  });
  expect(changed).toHaveBeenCalledOnce();
  expect(localStorage.getItem("buzz-thread-placement.v1")).toBe("main");
  window.removeEventListener("buzz-thread-placement-changed", changed);
  appearance.dispose();
});

it("changes the message and agent preferences through their own setters", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const changed = vi.fn();
  const events = [
    "buzz-follow-up-behavior-changed",
    "buzz-message-autocorrect-changed",
    "buzz-smooth-mouse-wheel-changed",
    "buzz-remember-mentioned-agents-changed",
    "buzz-search-message-sort-changed",
  ];
  for (const event of events) window.addEventListener(event, changed);
  expect(set(settings, "conversations.follow_up_behavior", "queue").value).toBe(
    "queue",
  );
  expect(set(settings, "conversations.autocorrect", true).value).toBe(true);
  expect(set(settings, "conversations.smooth_mouse_wheel", false).value).toBe(
    false,
  );
  expect(set(settings, "agents.remember_mentioned", false).value).toBe(false);
  expect(set(settings, "search.message_sort", "newest").value).toBe("newest");
  expect(changed).toHaveBeenCalledTimes(5);
  expect(localStorage.getItem("buzz-follow-up-behavior.v1")).toBe("queue");
  expect(localStorage.getItem("buzz-message-autocorrect.v1")).toBe("on");
  expect(localStorage.getItem("buzz-smooth-mouse-wheel.v1")).toBe("off");
  expect(localStorage.getItem("buzz-remember-mentioned-agents.v1")).toBe("off");
  expect(localStorage.getItem("buzz-search-message-sort.v1")).toBe("newest");
  // Booleans take only true or false, not their stored spelling.
  for (const value of ["on", "off", 1, 0])
    expect(() => set(settings, "agents.remember_mentioned", value)).toThrow(
      "agents.remember_mentioned takes true or false",
    );
  expect(() => set(settings, "search.message_sort", "recent")).toThrow(
    /search.message_sort takes/,
  );
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  for (const [key, value] of [
    ["conversations.follow_up_behavior", "immediate"],
    ["conversations.autocorrect", false],
    ["conversations.smooth_mouse_wheel", true],
    ["agents.remember_mentioned", true],
    ["search.message_sort", "relevance"],
  ] as const)
    expect(set(settings, key, value)).toMatchObject({
      value,
      saved: false,
      problem: expect.stringMatching(/could not be saved/),
    });
  vi.mocked(Storage.prototype.setItem).mockRestore();
  // Saving again clears each owner's unsaved state.
  for (const key of [
    "conversations.follow_up_behavior",
    "conversations.autocorrect",
    "conversations.smooth_mouse_wheel",
    "agents.remember_mentioned",
    "search.message_sort",
  ])
    expect(set(settings, key, settings.get(key).value).saved).toBe(true);
  for (const event of events) window.removeEventListener(event, changed);
  appearance.dispose();
});

it("changes message width, the clock and names through their own setters", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  expect(set(settings, "appearance.message_width", "wide").value).toBe("wide");
  expect(
    document.documentElement.style.getPropertyValue("--buzz-message-width"),
  ).toBe("78rem");
  expect(set(settings, "clock.hour_cycle", "h23").value).toBe("h23");
  expect(set(settings, "clock.seconds", true).value).toBe(true);
  expect(set(settings, "clock.message_timestamps", "hide-solo").value).toBe(
    "hide-solo",
  );
  expect(set(settings, "clock.local_time_details", false).value).toBe(false);
  expect(JSON.parse(localStorage.getItem("buzz-clock.v1") ?? "{}")).toEqual({
    hourCycle: "h23",
    seconds: true,
    messageTimestamps: "hide-solo",
    localTimeDetails: false,
  });
  expect(set(settings, "people.show_by", "full-name").value).toBe("full-name");
  expect(localStorage.getItem("buzz-name-preference.v1")).toBe("full-name");
  expect(() => set(settings, "clock.hour_cycle", "24")).toThrow(
    /clock.hour_cycle takes/,
  );
  // Leave the module-level clock as a fresh launch would find it.
  set(settings, "clock.hour_cycle", "system");
  set(settings, "clock.seconds", false);
  set(settings, "clock.message_timestamps", "show");
  set(settings, "clock.local_time_details", true);
  set(settings, "people.show_by", "username");
  appearance.dispose();
});

it("tells a subscriber about changes from the registry and from each owner", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const changed = vi.fn();
  const stop = settings.subscribe(changed);
  set(settings, "appearance.accent", "iris");
  expect(changed).toHaveBeenCalledTimes(1);
  // The Settings page calls the owners directly, not the registry.
  appearance.setMode("dark");
  expect(changed).toHaveBeenCalledTimes(2);
  set(settings, "clock.seconds", true);
  set(settings, "people.show_by", "full-name");
  set(settings, "conversations.autocorrect", true);
  set(settings, "conversations.smooth_mouse_wheel", false);
  set(settings, "search.message_sort", "newest");
  expect(changed).toHaveBeenCalledTimes(7);
  stop();
  set(settings, "clock.seconds", false);
  set(settings, "people.show_by", "username");
  set(settings, "conversations.smooth_mouse_wheel", true);
  set(settings, "search.message_sort", "relevance");
  expect(changed).toHaveBeenCalledTimes(7);
  appearance.dispose();
});

it("lets every plugin read and subscribe, and only one that declares host.deviceSettingWrites set", async () => {
  const appearance = createAppearance(window);
  const root = new Context();
  const scopes = new Map<string, CordisContext>();
  const runtime = new PluginRuntime(root, async ({ manifest }) => ({
    apply: (ctx) => void scopes.set(manifest.id, ctx),
  }));
  const { service: provided } = provideDeviceSettings(root, appearance);
  const plugin = (id: string, host?: PluginInfo["manifest"]["host"]) => ({
    manifest: { id, name: id, apiVersion: 1 as const, ...(host && { host }) },
    source: "external" as const,
    enabled: true,
    revision: "one",
    previous: null,
    reloadable: true,
    error: null,
  });
  runtime.reconcile([
    plugin("example.reader", { deviceSettingWrites: false }),
    plugin("example.writer", {
      deviceSettingWrites: true,
      secrets: [
        {
          id: "api",
          label: "API key",
          origins: ["https://api.example.com"],
          header: "authorization",
          scheme: "Bearer",
        },
      ],
    }),
  ]);
  await vi.waitFor(() => expect(scopes.size).toBe(2));
  const reader = scopes.get("example.reader")?.reflect.get("deviceSettings");
  const writer = scopes.get("example.writer")?.reflect.get("deviceSettings");

  const changed = vi.fn();
  const stop = reader.subscribe(changed);
  expect(() => reader.set("appearance.mode", "dark")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  expect(reader.get("appearance.mode").value).toBe("system");
  expect(changed).not.toHaveBeenCalled();

  expect(writer.set("appearance.mode", "dark").value).toBe("dark");
  // The owner that may write settings also carries its credential slots.
  const writerOwner = scopes.get("example.writer")?.pluginOwner;
  expect(writerOwner?.secretSlots).toEqual(["api"]);
  expect(Object.isFrozen(writerOwner?.secretSlots)).toBe(true);
  expect(() => writer.set("channels.new_private", false)).toThrow();
  expect(reader.get("appearance.mode").value).toBe("dark");
  expect(reader.list()[0]).toMatchObject({ value: "dark" });
  expect(changed).toHaveBeenCalledTimes(1);
  stop();

  // No way around the grant: the registry behind the service, a forged
  // owner, the host's own handle, or replacing a method for everyone.
  expect(reader.settings).toBeUndefined();
  const scope = scopes.get("example.reader");
  const forged = scope
    ?.extend({
      pluginOwner: { ...scope.pluginOwner, deviceSettingWrites: true },
    })
    .reflect.get("deviceSettings");
  expect(() => forged.set("appearance.mode", "light")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  expect(() => provided.set("appearance.mode", "light")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  const replace = () => writer;
  expect(() => {
    reader.set = replace;
  }).toThrow(TypeError);
  expect(() => {
    Object.getPrototypeOf(reader).set = replace;
  }).toThrow(TypeError);
  expect(() =>
    Object.defineProperty(reader, "set", { value: replace }),
  ).toThrow(TypeError);
  expect(() => reader.set("appearance.mode", "light")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  expect(reader.get("appearance.mode").value).toBe("dark");
  expect(writer.set("appearance.mode", "light").value).toBe("light");
  await runtime.dispose();
  await root.fiber.dispose();
  appearance.dispose();
});

it("lets an agent turn avatar animation off and on, and an open avatar and the Settings switch follow at once", async () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const entry = settings
    .list()
    .find(({ key }) => key === "appearance.animate_avatars");
  expect(entry).toMatchObject({ value: true, saved: true });
  // An agent can explain why nothing moves.
  expect(`${entry?.description} ${entry?.applies}`).toMatch(/Reduce motion/);
  const plays = stubAnimationPlays();
  const apng = readFileSync("tests/fixtures/attachment-media/animated.png");
  vi.stubGlobal("fetch", async (url: string) =>
    url.includes("/media?") ? new Response(apng) : Response.json({}),
  );
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = () => Promise.resolve();
      removeAttribute() {}
    },
  );
  const origin = "https://current.example";
  const picture = `${origin}/media/${"a".repeat(64)}.png#buzz-anim=${encodeURIComponent(`${origin}/media/${"c".repeat(64)}.png`)}`;
  const play = newAvatarPlay();
  const avatar = renderHook(() =>
    useAvatarAnimation(picture, undefined, (url) => `/media?url=${url}`, play),
  );
  const page = render(createElement(AppearanceSettings, { appearance }), {
    wrapper: ToastProvider,
  });
  const toggle = () => screen.getByRole("switch", { name: "Animate avatars" });
  expect(toggle()).toBeChecked();
  await waitFor(() =>
    expect(avatar.result.current).toEqual({ src: plays[0], ending: false }),
  );
  act(() => {
    expect(set(settings, "appearance.animate_avatars", false).value).toBe(
      false,
    );
  });
  expect(avatar.result.current).toBeUndefined();
  expect(toggle()).not.toBeChecked();
  expect(localStorage.getItem("buzz-animate-avatars.v1")).toBe("off");
  expect(() => set(settings, "appearance.animate_avatars", "on")).toThrow(
    "appearance.animate_avatars takes true or false",
  );
  act(() => {
    set(settings, "appearance.animate_avatars", true);
  });
  expect(toggle()).toBeChecked();
  page.unmount();
  avatar.unmount();
  appearance.dispose();
});

it("lists plugins' own settings while they run, under their plugin's ID", async () => {
  const appearance = createAppearance(window);
  const root = new Context();
  const scopes = new Map<string, CordisContext>();
  const runtime = new PluginRuntime(root, async ({ manifest }) => ({
    apply: (ctx) => void scopes.set(manifest.id, ctx),
  }));
  // A replaced revision stays loaded until this settles.
  let drained = () => {};
  runtime.drainReplaced(
    () =>
      new Promise<void>((resolve) => {
        drained = resolve;
      }),
  );
  const { settings } = provideDeviceSettings(root, appearance);
  const plugin = (id: string, revision = "one") => ({
    manifest: {
      id,
      name: id,
      apiVersion: 1 as const,
      ...(id === "example.writer" && { host: { deviceSettingWrites: true } }),
      ...(id === "example.mover" && { host: { pluginSettingWrites: true } }),
    },
    source: "external" as const,
    enabled: true,
    revision,
    previous: null,
    reloadable: true,
    error: null,
  });
  const ids = [
    "example.rows-plus",
    "example.2fa",
    "appearance",
    "example.writer",
    "example.mover",
  ];
  runtime.reconcile(ids.map((id) => plugin(id)));
  await vi.waitFor(() => expect(scopes.size).toBe(5));
  const service = (id: string) => scopes.get(id)?.reflect.get("deviceSettings");
  const rows = service("example.rows-plus");

  let compact = false;
  const listeners = new Set<() => void>();
  const own = {
    id: "compact",
    description: "Compact rows.",
    schema: { type: "boolean" },
    read: () => ({ value: compact }),
    write: (value: unknown) => {
      if (localStorage.getItem("full") === "yes")
        throw new Error("Storage is full");
      compact = value === true;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } as const;

  const changed = vi.fn();
  let stop = settings.subscribe(changed);
  const unregister = rows.register(own);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(settings.get("example.rows_plus.compact")).toMatchObject({
    value: false,
    saved: true,
    schema: { type: "boolean" },
  });
  expect(settings.list().at(-1)?.key).toBe("example.rows_plus.compact");
  // Agents set it through the same registry, and hear the plugin's own
  // changes.
  expect(settings.set("example.rows_plus.compact", true).value).toBe(true);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(() => settings.set("example.rows_plus.compact", "yes")).toThrow(
    "true or false",
  );
  localStorage.setItem("full", "yes");
  expect(() => settings.set("example.rows_plus.compact", false)).toThrow(
    "Storage is full",
  );
  localStorage.removeItem("full");

  // Every plugin reads other plugins' settings and changes its own; changing
  // another plugin's needs host.pluginSettingWrites, and Buzz's needs
  // host.deviceSettingWrites, as install review says.
  const writer = service("example.writer");
  const mover = service("example.mover");
  const reader = service("example.2fa");
  expect(reader.get("example.rows_plus.compact").value).toBe(true);
  expect(reader.list().map((state: { key: string }) => state.key)).toContain(
    "example.rows_plus.compact",
  );
  expect(() => reader.set("example.rows_plus.compact", false)).toThrow(
    "Declare host.pluginSettingWrites",
  );
  expect(() => writer.set("example.rows_plus.compact", false)).toThrow(
    "Declare host.pluginSettingWrites",
  );
  expect(settings.get("example.rows_plus.compact").value).toBe(true);
  expect(rows.set("example.rows_plus.compact", false).value).toBe(false);
  expect(mover.set("example.rows_plus.compact", true).value).toBe(true);
  expect(mover.set("example.rows_plus.compact", false).value).toBe(false);
  expect(compact).toBe(false);
  expect(() => mover.set("appearance.mode", "dark")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  expect(writer.set("appearance.mode", "dark").value).toBe("dark");

  // Every plugin ID makes a key, digits leading a segment included.
  service("example.2fa").register({ ...own, id: "enabled" });
  expect(settings.get("example.2fa.enabled").value).toBe(compact);

  // Names stay in the plugin's own area, can't be taken twice, and only the
  // runtime's own owner can register.
  expect(() => rows.register({ ...own, id: "Bad-Name" })).toThrow(
    "lowercase letters",
  );
  expect(() => rows.register(own)).toThrow("is taken");
  // Buzz's own areas aren't any plugin's, existing keys or new ones.
  expect(() => service("appearance").register({ ...own, id: "mode" })).toThrow(
    "appearance is Buzz's own area",
  );
  expect(() => service("appearance").register({ ...own, id: "theme" })).toThrow(
    "appearance is Buzz's own area",
  );
  const scope = scopes.get("example.rows-plus");
  const forged = scope
    ?.extend({ pluginOwner: { ...scope.pluginOwner } })
    .reflect.get("deviceSettings");
  expect(() => forged.register({ ...own, id: "free" })).toThrow(
    "Only a plugin",
  );

  // The definition is checked and copied when it is registered.
  for (const schema of [
    undefined,
    { type: "string" },
    { type: "string", enum: [] },
    { type: "integer", minimum: 2, maximum: 1, multipleOf: 1 },
    {
      type: "integer",
      minimum: -2,
      maximum: Number.MAX_SAFE_INTEGER,
      multipleOf: 2,
    },
    { type: "number" },
  ])
    expect(() => rows.register({ ...own, id: "bad", schema })).toThrow(
      "schema",
    );
  expect(() => rows.register({ ...own, id: "bad", read: undefined })).toThrow(
    "read must be a function",
  );
  const options = ["a", "b"];
  let choice = "a";
  rows.register({
    ...own,
    id: "choice",
    schema: { type: "string", enum: options },
    read: () => ({ value: choice }),
    write: (value: unknown) => {
      choice = String(value);
    },
  });
  options.push("c");
  expect(() => settings.set("example.rows_plus.choice", "c")).toThrow(
    '"a", "b"',
  );
  expect(Object.isFrozen(settings.get("example.rows_plus.choice").schema)).toBe(
    true,
  );

  // A setting that reads a value outside its schema, or throws, is left out
  // of the list and the rest, Buzz's own included, still work.
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("reportError", undefined);
  choice = "z";
  rows.register({
    ...own,
    id: "broken",
    read: () => {
      throw new Error("unreadable");
    },
  });
  const keys = settings.list().map((state) => state.key);
  expect(keys).toContain("appearance.mode");
  expect(keys).toContain("example.rows_plus.compact");
  expect(keys).not.toContain("example.rows_plus.choice");
  expect(keys).not.toContain("example.rows_plus.broken");
  expect(() => settings.get("example.rows_plus.choice")).toThrow(
    "which its schema doesn't allow",
  );
  expect(settings.set("appearance.mode", "dark").value).toBe("dark");

  // A source that returns no unsubscribe, or throws from it, can't stop the
  // others from stopping.
  rows.register({ ...own, id: "deaf", subscribe: () => undefined });
  rows.register({
    ...own,
    id: "loud",
    subscribe: () => () => {
      throw new Error("won't stop");
    },
  });
  // Sources are joined while any subscription is open: close them all.
  stop();
  const extra = settings.subscribe(() => {});
  const before = listeners.size;
  expect(() => extra()).not.toThrow();
  expect(listeners.size).toBe(before - 1);
  stop = settings.subscribe(changed);
  vi.unstubAllGlobals();
  reported.mockRestore();

  // Gone once unregistered, and its key free again.
  unregister();
  expect(() => settings.get("example.rows_plus.compact")).toThrow(
    "No Buzz setting",
  );
  rows.register(own);

  // A new revision registers the same key while the old one drains, and only
  // the active revision's is listed.
  runtime.reconcile([
    plugin("example.rows-plus", "two"),
    plugin("example.2fa"),
    plugin("appearance"),
  ]);
  await vi.waitFor(() =>
    expect(scopes.get("example.rows-plus")?.pluginOwner?.revision).toBe("two"),
  );
  service("example.rows-plus").register(own);
  expect(
    settings
      .list()
      .filter((state) => state.key === "example.rows_plus.compact"),
  ).toHaveLength(1);
  drained();

  // Stopping the plugin ends its settings and leaves the others'.
  runtime.reconcile([plugin("example.2fa"), plugin("appearance")]);
  await vi.waitFor(() =>
    expect(() => settings.get("example.rows_plus.compact")).toThrow(
      "No Buzz setting",
    ),
  );
  expect(settings.get("example.2fa.enabled").value).toBe(compact);
  stop();
  await runtime.dispose();
  await root.fiber.dispose();
  appearance.dispose();
});

it("tells a subscriber that subscribes again on each change once per registration", async () => {
  const appearance = createAppearance(window);
  const root = new Context();
  const scopes = new Map<string, CordisContext>();
  const runtime = new PluginRuntime(root, async ({ manifest }) => ({
    apply: (ctx) => void scopes.set(manifest.id, ctx),
  }));
  const { settings } = provideDeviceSettings(root, appearance);
  runtime.reconcile([
    {
      manifest: { id: "example.rows", name: "Rows", apiVersion: 1 as const },
      source: "external" as const,
      enabled: true,
      revision: "one",
      previous: null,
      reloadable: true,
      error: null,
    },
  ]);
  await vi.waitFor(() => expect(scopes.size).toBe(1));
  // Rebuilds its subscription whenever it hears a change, as a component
  // whose effect depends on the settings might. Bounded, so a regression
  // fails rather than hangs.
  let heard = 0;
  let stop = () => {};
  const onChange = () => {
    heard += 1;
    if (heard > 50) return;
    stop();
    stop = settings.subscribe(onChange);
  };
  stop = settings.subscribe(onChange);
  scopes
    .get("example.rows")
    ?.reflect.get("deviceSettings")
    .register({
      id: "compact",
      description: "Compact rows.",
      schema: { type: "boolean" },
      read: () => ({ value: false }),
      write: () => {},
      subscribe: () => () => {},
    });
  expect(heard).toBe(1);
  stop();
});

it("hears the rest when a plugin setting's subscribe throws, and reports it once", async () => {
  const appearance = createAppearance(window);
  const root = new Context();
  const scopes = new Map<string, CordisContext>();
  const runtime = new PluginRuntime(root, async ({ manifest }) => ({
    apply: (ctx) => void scopes.set(manifest.id, ctx),
  }));
  const { settings } = provideDeviceSettings(root, appearance);
  runtime.reconcile([
    {
      manifest: { id: "example.rows", name: "Rows", apiVersion: 1 as const },
      source: "external" as const,
      enabled: true,
      revision: "one",
      previous: null,
      reloadable: true,
      error: null,
    },
  ]);
  await vi.waitFor(() => expect(scopes.size).toBe(1));
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("reportError", undefined);
  const service = scopes.get("example.rows")?.reflect.get("deviceSettings");
  const base = {
    description: "A preference.",
    schema: { type: "boolean" },
    read: () => ({ value: false }),
    write: () => {},
  } as const;
  service.register({
    ...base,
    id: "broken",
    subscribe: () => {
      throw new Error("can't listen");
    },
  });
  let value = false;
  const listeners = new Set<() => void>();
  service.register({
    ...base,
    id: "working",
    read: () => ({ value }),
    write: (next: unknown) => {
      value = next === true;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  });
  const heard = vi.fn();
  let stop = () => {};
  expect(() => {
    stop = settings.subscribe(heard);
  }).not.toThrow();
  expect(
    reported.mock.calls.filter(([error]) =>
      String((error as Error)?.message).includes("can't listen"),
    ),
  ).toHaveLength(1);
  settings.set("example.rows.working", true);
  expect(heard).toHaveBeenCalledTimes(1);
  stop();
  expect(listeners.size).toBe(0);
  vi.unstubAllGlobals();
  reported.mockRestore();
});
