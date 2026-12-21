import { expect, it } from "vitest";
import { gitUpdateOffers } from "./git-update-offers";
import type { ManagedPlugins, PluginInfo } from "./types";
import { createPluginUpdateChecks } from "./update-checks";
import type { PluginImports } from "./types";

const installed = "a".repeat(64);
const commit = "B".repeat(40);
const plugin = (id: string, path = id, extra: Partial<PluginInfo> = {}) =>
  ({
    manifest: { id, name: id, apiVersion: 1 },
    source: "external",
    enabled: true,
    revision: installed,
    previous: null,
    reloadable: true,
    error: null,
    updateSource: {
      repository: "https://example.com/plugins",
      reference: "main",
      path,
    },
    ...extra,
  }) as PluginInfo;

it("offers each checked Git update pinned to the commit its check read", async () => {
  const plugins = [
    plugin("example.newer"),
    plugin("example.current"),
    plugin("example.root", "."),
    plugin("example.managed"),
    plugin("example.folder", "x", {
      updateSource: { root: "/tmp", path: "x" },
    }),
  ];
  const checks = createPluginUpdateChecks({
    checkGit: async () => ({
      token: "",
      source: "https://example.com/plugins",
      commit,
      warnings: [],
      candidates: plugins.map((item) => ({
        path: (item.updateSource as { path: string }).path,
        manifest: item.manifest,
        revision:
          item.manifest.id === "example.current" ? installed : "c".repeat(64),
      })),
    }),
    checkFolder: async () => ({ revision: "d".repeat(64) }),
  } as unknown as PluginImports);
  await Promise.all(plugins.map((item) => checks.check(item)));
  const managed = {
    status: "ready",
    source: "Policy",
    plugins: [{ id: "example.managed", state: "outdated" }],
  } as unknown as ManagedPlugins;

  expect(gitUpdateOffers(plugins, checks.snapshot(), managed)).toEqual([
    {
      id: "example.newer",
      repository: "https://example.com/plugins",
      reference: "main",
      path: "example.newer",
      commit: commit.toLowerCase(),
      installedRevision: installed,
    },
    {
      id: "example.root",
      repository: "https://example.com/plugins",
      reference: "main",
      commit: commit.toLowerCase(),
      installedRevision: installed,
    },
  ]);
});
