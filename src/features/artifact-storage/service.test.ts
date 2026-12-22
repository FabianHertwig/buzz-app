import { Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import type { JsonValue } from "../navigation/targets";
import { ArtifactStorageService } from "./service";
import type { HostArtifactCollection } from "./types";

it("binds collection ownership to the calling plugin and fences scope changes", async () => {
  const root = new Context();
  let scope = { viewer: "viewer", selected: "https://relay.test" };
  const subscribers = new Set<() => void>();
  root.provide("communityReader", {
    snapshot: () => scope,
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
  });
  const service = new ArtifactStorageService(root);
  const plugin = root.extend({
    pluginOwner: { id: "test.plugin", revision: "one" },
  });
  const definition = {
    name: "tasks",
    type: "test.task",
    version: 1,
    project: () => [],
  };
  expect(() => root.artifactStorage.open(definition)).toThrow("needs a plugin");
  // Storage is the external boundary here; browser tests exercise its real transactions.
  const get = vi.fn(async () => undefined);
  const getMany = vi.fn(async () => [undefined]);
  const close = vi.fn();
  const scopeDescriptor = Object.freeze({
    viewer: "viewer",
    relay: "https://relay.test",
    partition: "https://relay.test:viewer",
  });
  const refreshError = vi.fn(async () => null);
  const pageMatching = vi.fn(async () => ({ entries: [] }));
  const hasEntries = vi.fn(async () => [true, false]);
  let preference: JsonValue | undefined;
  const updateWithArtifacts: HostArtifactCollection["preferences"]["updateWithArtifacts"] =
    async (_id, _inputs, change) => {
      await Promise.resolve();
      preference = change(undefined, [undefined]);
    };
  const stop = vi.fn();
  const stopChanges = vi.fn();
  const subscribe = vi.fn((_listener: () => void) => stop);
  const subscribeChanges = vi.fn(
    (_listener: Parameters<HostArtifactCollection["subscribeChanges"]>[0]) =>
      stopChanges,
  );
  const collection = {
    get,
    getMany,
    close,
    refreshError,
    pageMatching,
    hasEntries,
    preferences: { updateWithArtifacts },
    subscribe,
    subscribeChanges,
    scope: scopeDescriptor,
  };
  const factory = vi.fn(() => collection);
  const stores = service as unknown as { stores: Map<string, unknown> };
  stores.stores.set(JSON.stringify(["viewer", "https://relay.test"]), {
    collection: factory,
    close: vi.fn(),
  });
  const listener = vi.fn();
  service.onOpen(listener);
  const effects = root.fiber.getEffects().length;
  for (let i = 0; i < 50; i++) {
    const temporary = plugin.artifactStorage.open(definition);
    expect(root.fiber.getEffects()).toHaveLength(effects + 1);
    temporary.close();
    expect(root.fiber.getEffects()).toHaveLength(effects);
  }
  listener.mockClear();
  const handle = plugin.artifactStorage.open(definition);
  expect(factory).toHaveBeenCalledWith("test.plugin", definition);
  expect(listener.mock.calls[0]?.[0]).toMatchObject({
    owner: "test.plugin",
    viewer: "viewer",
    relay: "https://relay.test",
    collection,
  });
  expect(handle).not.toHaveProperty("applyBatch");
  expect(handle.scope).toBe(scopeDescriptor);
  const changed = vi.fn();
  const changedIds = vi.fn();
  const unsubscribe = handle.subscribe(changed);
  const unsubscribeChanges = handle.subscribeChanges?.(changedIds);
  const deliver = subscribe.mock.calls[0]?.[0];
  const deliverChange = subscribeChanges.mock.calls[0]?.[0];
  deliver?.();
  deliverChange?.({ reset: true });
  expect(changed).toHaveBeenCalledOnce();
  expect(changedIds).toHaveBeenCalledOnce();
  expect(await handle.refreshError()).toBeNull();
  expect(refreshError).toHaveBeenCalledOnce();
  await handle.get("task");
  expect(get).toHaveBeenCalledWith("task");
  expect(await handle.getMany?.(["task"])).toEqual([undefined]);
  expect(getMany).toHaveBeenCalledWith(["task"]);
  const query = {
    index: "all",
    value: "",
    membership: { index: "search", value: "term" },
  };
  expect(await handle.pageMatching?.(query)).toEqual({ entries: [] });
  const values = ["term", "missing"];
  expect(await handle.hasEntries?.("search", values)).toEqual([true, false]);
  expect(hasEntries).toHaveBeenCalledWith("search", values);
  await handle.preferences.updateWithArtifacts?.("task", ["input"], () => true);
  expect(preference).toBe(true);
  const inFlight = handle.pageMatching?.(query);
  const batchInFlight = handle.getMany?.(["task"]);
  const probeInFlight = handle.hasEntries?.("search", values);
  const updateInFlight = handle.preferences.updateWithArtifacts?.(
    "task",
    ["input"],
    () => false,
  );
  const release = listener.mock.calls[0]?.[0].retain();
  close.mockClear();
  scope = { viewer: "other", selected: "https://relay.test" };
  await expect(inFlight).rejects.toThrow("scope changed");
  await expect(batchInFlight).rejects.toThrow("scope changed");
  await expect(probeInFlight).rejects.toThrow("scope changed");
  await expect(updateInFlight).rejects.toThrow("scope changed");
  expect(preference).toBe(true);
  expect(() => handle.subscribeChanges?.(changed)).toThrow("scope changed");
  for (const listener of subscribers) listener();
  expect(listener.mock.calls[0]?.[0].signal.aborted).toBe(true);
  expect(close).not.toHaveBeenCalled();
  deliver?.();
  deliverChange?.({ reset: true });
  expect(changed).toHaveBeenCalledOnce();
  expect(changedIds).toHaveBeenCalledOnce();
  unsubscribe();
  unsubscribeChanges?.();
  expect(stop).toHaveBeenCalledOnce();
  expect(stopChanges).toHaveBeenCalledOnce();
  expect(() => handle.get("task")).toThrow("scope changed");
  expect(() => handle.getMany?.(["task"])).toThrow("scope changed");
  expect(() => handle.hasEntries?.("search", values)).toThrow("scope changed");
  release();
  expect(close).toHaveBeenCalledOnce();
  await root.fiber.dispose();
});
