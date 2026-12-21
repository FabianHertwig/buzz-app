import { managedBy } from "./managed";
import { samePluginRelease } from "./same-release";
import type { ManagedPlugins, PluginInfo } from "./types";
import { pluginUpdateCheck, type UpdateCheck } from "./update-checks";
import type { GitPluginUpdateOffer } from "./url-update-batch";

const sha256 = /^[0-9a-f]{64}$/;

/**
 * Git installs whose last check found a newer release, as batch offers pinned
 * to the commit that check read. A managed plugin follows its policy instead.
 */
export function gitUpdateOffers(
  plugins: readonly PluginInfo[],
  snapshot: Readonly<Record<string, UpdateCheck>>,
  managed: ManagedPlugins | undefined,
): GitPluginUpdateOffer[] {
  const offers: GitPluginUpdateOffer[] = [];
  for (const plugin of plugins) {
    const source = plugin.updateSource;
    if (
      plugin.source !== "external" ||
      plugin.error !== null ||
      !source ||
      !("repository" in source) ||
      !sha256.test(plugin.revision) ||
      managedBy(managed, plugin.manifest.id)
    )
      continue;
    const check = pluginUpdateCheck(snapshot, plugin);
    if (
      !check ||
      check.checking ||
      check.error ||
      !check.commit ||
      !check.release ||
      samePluginRelease(check.release, plugin)
    )
      continue;
    offers.push({
      id: plugin.manifest.id,
      repository: source.repository,
      reference: source.reference,
      ...(source.path && source.path !== "." ? { path: source.path } : {}),
      commit: check.commit,
      installedRevision: plugin.revision,
    });
  }
  return offers;
}
