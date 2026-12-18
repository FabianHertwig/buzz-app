// Releasing a deleted plugin's protection from the owner's agents and defaults.
import { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "./native";
import { AgentsService } from "./service";
import {
  fakeCommunities,
  fakeNative,
  fakeRelay,
  other,
  viewer,
} from "./service-testing";
import { memoryStorage } from "./test-fakes";

const relay = fakeRelay();
const member = (
  pubkey: string,
  name: string,
  provider: string,
  owner = viewer,
): AgentIdentity => ({
  pubkey,
  relay: relay.origin,
  owner,
  type: "example/echo",
  name,
  deleted: false,
  protection: { provider, policy: {} },
  protectionRevision: 2,
});

async function start(identities: AgentIdentity[]) {
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
    settled: () => true,
  });
  const native = fakeNative(identities);
  const setProtection = vi.fn(async () => {});
  const setProtectionDefaults = vi.fn(async () => {});
  Object.assign(native, {
    setProtection,
    setProtectionDefaults,
    protectionDefaults: vi.fn(async () => ({
      revision: 3,
      defaults: { provider: "example", policy: {} },
    })),
  });
  const service = new AgentsService(
    ctx,
    fakeCommunities(relay).communities,
    native,
    memoryStorage(),
  );
  await service.refresh();
  // Retiring sessions before a save is changeProtection's, as for any change.
  const changes: { pubkey: string; protecting: boolean }[] = [];
  vi.spyOn(
    service as unknown as {
      changeProtection(
        pubkey: string,
        protecting: boolean,
        save: () => Promise<unknown>,
      ): Promise<void>;
    },
    "changeProtection",
  ).mockImplementation(async (pubkey, protecting, save) => {
    changes.push({ pubkey, protecting });
    await save();
  });
  return { service, setProtection, setProtectionDefaults, changes };
}

afterEach(() => vi.restoreAllMocks());

describe("deleting a protection plugin", () => {
  it("names the owner's agents and defaults it protects", async () => {
    const { service } = await start([
      member("a".repeat(63) + "1", "Worker", "example"),
      member("a".repeat(63) + "2", "Scout", "other"),
      member("a".repeat(63) + "3", "Theirs", "example", other),
    ]);
    await expect(service.protectedBy("example")).resolves.toEqual([
      "Worker",
      "new agents",
    ]);
    await expect(service.protectedBy("other")).resolves.toEqual(["Scout"]);
  });

  it("releases each of the owner's agents through a protection change, then the defaults", async () => {
    const worker = "a".repeat(63) + "1";
    const { service, setProtection, setProtectionDefaults, changes } =
      await start([
        member(worker, "Worker", "example"),
        member("a".repeat(63) + "2", "Scout", "other"),
        member("a".repeat(63) + "3", "Theirs", "example", other),
      ]);
    await service.releaseProtection("example");
    expect(changes).toEqual([{ pubkey: worker, protecting: false }]);
    expect(setProtection).toHaveBeenCalledExactlyOnceWith(
      worker,
      2,
      "example",
      null,
    );
    expect(setProtectionDefaults).toHaveBeenCalledWith(
      viewer,
      3,
      "example",
      null,
    );
  });

  it("stops at an agent it cannot release, leaving the rest and the defaults", async () => {
    const { service, setProtection, setProtectionDefaults } = await start([
      member("a".repeat(63) + "1", "Worker", "example"),
      member("a".repeat(63) + "2", "Scout", "example"),
    ]);
    setProtection.mockRejectedValueOnce(
      new Error("Quit the other copy of Buzz before changing protection"),
    );
    await expect(service.releaseProtection("example")).rejects.toThrow(
      "Quit the other copy of Buzz",
    );
    expect(setProtection).toHaveBeenCalledTimes(1);
    expect(setProtectionDefaults).not.toHaveBeenCalled();
  });
});
