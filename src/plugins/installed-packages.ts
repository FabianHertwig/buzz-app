import type { UrlPluginInstallSource } from "./installer";
import { managedBy } from "./managed";
import type { ManagedPlugins, PluginInfo, ReviewedUrlUpdate } from "./types";

export type InstalledPackage = {
  artifact: UrlPluginInstallSource;
  installed: ReviewedUrlUpdate["installed"];
};

// Reviewed URL updates only support unsigned packages with a recorded pin.
export function comparePackagePin(
  plugin: PluginInfo | undefined,
  sha256: string,
) {
  const source = plugin?.updateSource;
  if (
    plugin?.source === "external" &&
    plugin.error === null &&
    plugin.publisher == null &&
    !plugin.hasSignature &&
    source &&
    "url" in source &&
    /^[0-9a-f]{64}$/.test(source.sha256) &&
    source.sha256 === plugin.revision
  )
    return { installed: source, current: source.sha256 === sha256 };
}

// A catalog can move the digest in a content-addressed path, never the host.
function samePackageUrl(
  installed: InstalledPackage["installed"],
  artifact: UrlPluginInstallSource,
) {
  if (installed.url === artifact.url) return true;
  const target = new URL(artifact.url);
  if (!target.pathname.includes(artifact.sha256)) return false;
  target.pathname = target.pathname.replace(artifact.sha256, installed.sha256);
  return target.href === installed.url;
}

/** Compare validated catalog entries. A different pin is an offer, not proof of version order. */
export function installedPackages<
  T extends { artifact: UrlPluginInstallSource },
>(
  plugins: readonly PluginInfo[],
  managed: ManagedPlugins | undefined,
  listings: readonly T[],
  checkPackages = true,
) {
  const releases = new Map<string, T[]>();
  for (const listing of listings) {
    const id = listing.artifact.id;
    const group = releases.get(id);
    if (group) group.push(listing);
    else releases.set(id, [listing]);
  }
  // Batch review also requires exactly one installation for the ID.
  const seen = new Set<string>();
  for (const {
    manifest: { id },
  } of plugins) {
    if (seen.has(id)) releases.delete(id);
    seen.add(id);
  }
  const matched = new Map<string, T>();
  const updates = new Map<string, InstalledPackage>();
  const current = new Map<string, InstalledPackage>();
  let incomplete = false;
  for (const plugin of plugins) {
    const id = plugin.manifest.id;
    const source = plugin.updateSource;
    if (plugin.source !== "external" || !source || !("url" in source)) continue;
    const group = releases.get(id);
    // A unique saved release identifies its setup, not which sibling to update to.
    if (group && group.length > 1) {
      const exact = group.filter(
        ({ artifact }) =>
          artifact.url === source.url && artifact.sha256 === source.sha256,
      );
      if (exact.length === 1 && exact[0]) matched.set(id, exact[0]);
      if (checkPackages && !managedBy(managed, id)) incomplete = true;
      continue;
    }
    const listing = group?.[0];
    const pin = listing && comparePackagePin(plugin, listing.artifact.sha256);
    const verified =
      listing && pin && samePackageUrl(pin.installed, listing.artifact);
    // Exact metadata can identify the listing even when review isn't supported.
    if (
      listing &&
      (verified ||
        (listing.artifact.url === source.url &&
          listing.artifact.sha256 === source.sha256))
    )
      matched.set(id, listing);
    if (!checkPackages || managedBy(managed, id)) continue;
    if (!verified) {
      incomplete = true;
      continue;
    }
    const { artifact } = listing;
    const destination = pin.current ? current : updates;
    destination.set(id, { artifact, installed: pin.installed });
  }
  return { matched, updates, current, incomplete };
}
