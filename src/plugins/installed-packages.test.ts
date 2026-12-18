import { expect, it } from "vitest";
import type { PluginInfo } from "./types";
import { installedPackages } from "./installed-packages";

const id = "publisher.notes";
const source = (sha256: string) => ({
  url: `https://example.org/${id}-${sha256}.json`,
  sha256,
});
const old = source("a".repeat(64));
const next = source("b".repeat(64));
const listing = { artifact: { id, ...next } };
const plugin: PluginInfo = {
  manifest: { id, name: "Notes", apiVersion: 1 },
  enabled: false,
  reloadable: true,
  source: "external",
  error: null,
  previous: null,
  updateSource: old,
  revision: old.sha256,
};

it("distinguishes a changed publisher package from an exact reinstall", () => {
  const releases = installedPackages([plugin], undefined, [listing]);
  expect(releases.updates.get(id)).toEqual({
    artifact: listing.artifact,
    installed: old,
  });
  expect(releases.current.size).toBe(0);
  expect(releases.incomplete).toBe(false);
  const current = installedPackages(
    [{ ...plugin, updateSource: next, revision: next.sha256 }],
    undefined,
    [listing],
  );
  expect(current.current.has(id)).toBe(true);
  expect(current.updates.size).toBe(0);
});

it("shows the listing for a managed release but leaves updates to policy", () => {
  const releases = installedPackages(
    [plugin],
    {
      status: "ready",
      source: "Example",
      path: "policy",
      plugins: [{ ...listing.artifact, state: "outdated" }],
      problems: [],
    },
    [listing],
  );
  expect(releases.matched.get(id)).toEqual(listing);
  expect(releases.current.size).toBe(0);
  expect(releases.updates.size).toBe(0);
  expect(releases.incomplete).toBe(false);
});

it("keeps a unique installed listing for setup without choosing an update among sibling releases", () => {
  const exact = { artifact: { id, ...old } };
  const releases = installedPackages([plugin], undefined, [listing, exact]);
  expect(releases.matched.get(id)).toEqual(exact);
  expect(releases.incomplete).toBe(true);
  expect(releases.current.size + releases.updates.size).toBe(0);
  expect(
    installedPackages([plugin], undefined, [exact, exact]).matched.size,
  ).toBe(0);
});

it("reports ambiguous, missing and unrelated packages without offering a replacement", () => {
  for (const releases of [
    installedPackages([plugin], undefined, []),
    installedPackages([plugin, plugin], undefined, [listing]),
    installedPackages([plugin], undefined, [listing, listing]),
    installedPackages(
      [
        {
          ...plugin,
          updateSource: { ...old, url: "https://other.example.org/notes.json" },
        },
      ],
      undefined,
      [listing],
    ),
    installedPackages([{ ...plugin, hasSignature: true }], undefined, [
      listing,
    ]),
    installedPackages([{ ...plugin, revision: next.sha256 }], undefined, [
      listing,
    ]),
  ]) {
    expect(releases.matched.size).toBe(0);
    expect(releases.incomplete).toBe(true);
    expect(releases.current.size + releases.updates.size).toBe(0);
  }
});

it("accepts a stable download path but never substitutes a digest in the hostname", () => {
  const stable = { ...listing.artifact, url: "https://example.org/notes.json" };
  const releases = installedPackages(
    [{ ...plugin, updateSource: { ...old, url: stable.url } }],
    undefined,
    [{ artifact: stable }],
  );
  expect(releases.updates.has(id)).toBe(true);
  const host = (digest: string) => `https://${digest}.example.org/notes.json`;
  const unrelated = installedPackages(
    [{ ...plugin, updateSource: { ...old, url: host(old.sha256) } }],
    undefined,
    [{ artifact: { ...next, id, url: host(next.sha256) } }],
  );
  expect(unrelated.updates.size).toBe(0);
  expect(unrelated.incomplete).toBe(true);
});
