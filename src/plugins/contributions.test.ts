import { type Context as CordisContext, Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import {
  createContributions,
  resolveMatch,
  type Contribution,
  type MatchOrder,
} from "./contributions";
import { PluginRuntime } from "./runtime";

const entry = (key: string, order?: MatchOrder) =>
  Object.freeze({
    key,
    pluginId: key.split("/")[0] ?? key,
    revision: "one",
    matches: () => true,
    order,
  }) as Contribution<{ matches(target: string): boolean; order?: MatchOrder }>;

it("treats a non-finite order result as the default band", () => {
  // Keys sort the default-band entry first, then the non-finite results, then
  // the catch-all. Honouring -Infinity would promote "b/neg" over "a/zero".
  const zero = entry("a/zero");
  const nonFinite = [
    entry("b/neg", () => Number.NEGATIVE_INFINITY),
    entry("c/nan", () => Number.NaN),
    entry("d/inf", () => Number.POSITIVE_INFINITY),
  ];
  const fallback = entry("z/fallback", 100);
  expect(resolveMatch([fallback, ...nonFinite, zero], "x")?.key).toBe("a/zero");
  // Without a declared default, the non-finite results still tie at 0 and
  // beat the catch-all band rather than being skipped.
  expect(resolveMatch([fallback, ...nonFinite], "x")?.key).toBe("b/neg");
});

it("tells each listener once per change: not one added or stopped during it", async () => {
  const root = new Context();
  const scopes = new Map<string, CordisContext>();
  const runtime = new PluginRuntime(root, async ({ manifest }) => ({
    apply: (ctx) => void scopes.set(manifest.id, ctx),
  }));
  const contributions = createContributions<{ id: string }>(root);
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
  const added = vi.fn();
  const stopped = vi.fn();
  let stop = () => {};
  const first = vi.fn(() => {
    stop();
    contributions.subscribe(added);
  });
  contributions.subscribe(first);
  stop = contributions.subscribe(stopped);
  const scope = scopes.get("example.rows");
  if (!scope) throw new Error("no scope");
  contributions.register(scope, { id: "one" });
  expect(first).toHaveBeenCalledTimes(1);
  expect(added).not.toHaveBeenCalled();
  expect(stopped).not.toHaveBeenCalled();
});
