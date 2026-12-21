// @vitest-environment jsdom
import { setImmediate as settle } from "node:timers/promises";
import { Context } from "@deepseek-ai/cordis";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsService } from "../../src/features/agents/service";
import {
  fakeCommunities,
  fakeRelay,
} from "../../src/features/agents/service-testing";
import { memoryStorage } from "../../src/features/agents/test-fakes";
import { PluginRuntime } from "../../src/plugins/runtime";
import type { PluginInfo } from "../../src/plugins/types";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function fixture() {
  vi.resetModules();
  const { localAgentPlugin, localAgentsNative, localAgentKey } = await import(
    "./local-agents-fixture"
  );
  const root = new Context();
  const applied = Promise.withResolvers<void>();
  const activation = Promise.withResolvers<void>();
  const runtime = new PluginRuntime(root, async () => ({
    ...localAgentPlugin.module,
    async apply(ctx) {
      await localAgentPlugin.module.apply(ctx);
      applied.resolve();
      await activation.promise;
    },
  }));
  cleanups.push(async () => {
    activation.resolve();
    await runtime.dispose();
    await root.fiber.dispose();
  });
  const relay = fakeRelay();
  // As the selected community's relay does, the plugin hears a change before
  // the agent service rebinds to it.
  const heard = new Set<() => void>();
  relay.relay.subscribe(() => {
    for (const listener of heard) listener();
  });
  root.provide("relay", {
    ...relay.relay,
    subscribe(listener: () => void) {
      heard.add(listener);
      return () => heard.delete(listener);
    },
  });
  root.provide("navigation", { open: async () => {} });
  const native = localAgentsNative();
  const service = new AgentsService(
    root,
    fakeCommunities(relay).communities,
    native,
    memoryStorage(),
  );
  await vi.waitFor(() => expect(service.snapshot().status).toBe("ready"));
  const plugin: PluginInfo = {
    manifest: localAgentPlugin.manifest,
    source: "bundled",
    enabled: true,
    revision: "bundled",
    previous: null,
    reloadable: false,
    error: null,
  };
  return {
    service,
    native,
    relay,
    key: localAgentKey,
    async start() {
      runtime.reconcile([plugin]);
      await applied.promise;
      await settle();
    },
    async activate() {
      activation.resolve();
      await vi.waitFor(() =>
        expect(runtime.snapshot()[plugin.manifest.id]?.status).toBe("active"),
      );
      await settle();
    },
  };
}

it("creates the fixture agent only after its registered type becomes usable", async () => {
  const f = await fixture();
  const create = vi.spyOn(f.native, "create");
  await f.start();
  expect(f.service.types()).toEqual([]);
  expect(create).not.toHaveBeenCalled();

  await f.activate();
  await vi.waitFor(() =>
    expect(f.service.find(f.key)).toMatchObject({ name: "Local tester" }),
  );
  expect(create).toHaveBeenCalledTimes(1);
});

it("handles rejected creation and can bootstrap on the next readiness notification", async () => {
  const f = await fixture();
  const failure = Promise.withResolvers<never>();
  const create = vi
    .spyOn(f.native, "create")
    .mockImplementationOnce(() => failure.promise);
  await f.start();
  await f.activate();
  expect(create).toHaveBeenCalledTimes(1);
  f.relay.connect(true);
  await settle();
  expect(create).toHaveBeenCalledTimes(1);

  failure.reject(new Error("Fixture native creation unavailable"));
  await settle();
  expect(f.service.find(f.key)).toBeUndefined();
  f.relay.connect(true);
  await vi.waitFor(() =>
    expect(f.service.find(f.key)).toMatchObject({ name: "Local tester" }),
  );
  expect(create).toHaveBeenCalledTimes(2);
});

it("keeps the created agent and its settings across a reload", async () => {
  const f = await fixture();
  const create = vi.spyOn(f.native, "create");
  await f.start();
  await f.activate();
  await vi.waitFor(() => expect(f.service.find(f.key)).toBeDefined());
  const list = { servers: [], enabledInherited: ["tools"] };
  await f.service.setMcp(f.key, list);

  f.relay.reload();
  await settle();
  f.relay.connect(true);
  await vi.waitFor(() => expect(f.service.find(f.key)).toBeDefined());
  await settle();
  expect(create).toHaveBeenCalledTimes(1);
  expect(f.service.currentMcp(f.key)).toEqual({ ok: true, list });
});
