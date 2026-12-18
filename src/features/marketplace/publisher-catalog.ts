import { listingImageUrl } from "./media-url";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  type OpenTarget,
  type UrlPluginSource,
  parsePluginLinkSource,
} from "../navigation/targets";

export const publisherCatalogEnabled =
  import.meta.env.VITE_BUZZ_PLUGIN_CATALOG_ENABLED === "1" && isTauri();
const slugPattern = /^[a-z0-9-]{1,120}$/;
export const publisherCatalogName =
  import.meta.env.VITE_BUZZ_PLUGIN_CATALOG_NAME?.trim() || "Publisher Plugins";
const legacyPluginId = import.meta.env.VITE_BUZZ_PLUGIN_CATALOG_LEGACY_ID;

export function marketplaceRoute(slug: string | null) {
  return {
    version: 1,
    params: { marketplace: true, ...(slug && { slug }) },
  } as const;
}

export function marketplaceCategoryRoute(category: string | null) {
  return {
    version: 1,
    params: { marketplace: true, ...(category && { category }) },
  } as const;
}

export function marketplaceCategory(target: OpenTarget | undefined) {
  if (marketplaceSlug(target) !== null || target?.kind !== "settings") return;
  const params = target.route?.params;
  if (
    params &&
    typeof params === "object" &&
    "category" in params &&
    typeof params.category === "string" &&
    slugPattern.test(params.category)
  ) {
    return params.category;
  }
}

export function marketplaceSlug(
  target: OpenTarget | undefined,
): string | null | undefined {
  if (
    target?.kind !== "settings" ||
    target.section !== "plugins" ||
    target.route?.version !== 1
  )
    return undefined;
  const params = target.route.params;
  if (
    !params ||
    typeof params !== "object" ||
    !("marketplace" in params) ||
    params.marketplace !== true
  )
    return undefined;
  return "slug" in params &&
    typeof params.slug === "string" &&
    slugPattern.test(params.slug)
    ? params.slug
    : null;
}

export function inlineMarketplaceSlug(target: OpenTarget) {
  const slug = marketplaceSlug(target);
  if (!slug || target.kind !== "settings") return;
  const params = target.route?.params;
  return params &&
    typeof params === "object" &&
    "inline" in params &&
    params.inline === true
    ? slug
    : undefined;
}

export function legacyPublisherMarketplaceTarget(
  target: OpenTarget,
): OpenTarget | undefined {
  if (
    !publisherCatalogEnabled ||
    !legacyPluginId ||
    target.kind !== "plugin" ||
    target.pluginId !== legacyPluginId ||
    (target.pageId !== undefined && target.pageId !== "marketplace")
  )
    return undefined;
  const params = target.params;
  const slug =
    params && typeof params === "object" && "slug" in params
      ? params.slug
      : null;
  if (slug !== null && (typeof slug !== "string" || !slugPattern.test(slug)))
    return undefined;
  return {
    version: 1,
    kind: "settings",
    section: "plugins",
    route: slug
      ? { version: 1, params: { marketplace: true, slug, inline: true } }
      : { version: 1, params: { marketplace: true, pluginTab: "marketplace" } },
    ...(target.scope !== undefined && { scope: target.scope }),
  };
}

export function matchesPublisherRelease(
  { artifact }: PublisherMarketplaceListing,
  source: UrlPluginSource,
) {
  return (
    artifact.id === source.id &&
    artifact.url === source.url &&
    artifact.sha256 === source.sha256
  );
}

export function publisherListingLink(
  listing: PublisherMarketplaceListing,
  pinned?: UrlPluginSource,
) {
  if (!pinned && legacyPluginId)
    return `buzz://plugin?id=${encodeURIComponent(legacyPluginId)}&page=marketplace&route.slug=${encodeURIComponent(listing.slug)}`;
  const { id, url, sha256 } = pinned ?? listing.artifact;
  return `buzz://plugin-install?id=${encodeURIComponent(id)}&url=${encodeURIComponent(url)}&sha256=${sha256}`;
}

type PublisherSetupStep = { title: string; detail: string; command?: string };

export type PublisherMarketplaceListing = {
  firstPublished?: number | undefined;
  latestRelease?: number | undefined;
  slug: string;
  name: string;
  tagline: string;
  description: string;
  category: string;
  browseCategory?: string;
  owner: string;
  maintainers?: readonly { name: string; github?: string }[];
  docsUrl?: string | undefined;
  sourceUrl?: string | undefined;
  setup?: readonly PublisherSetupStep[];
  artifact: UrlPluginSource;
  logo?: string | undefined;
  demo: string | undefined;
  artwork: string | undefined;
  screenshots?: readonly { url: string; caption: string }[];
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const string = (value: unknown) => (typeof value === "string" ? value : "");
const githubLogin = /^(?=.{1,39}$)[a-z0-9]+(?:-[a-z0-9]+)*$/i;

function catalogEventTime(value: unknown) {
  const { at, commit } = record(value);
  if (typeof at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(at))
    return;
  if (
    typeof commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    /^0+$/.test(commit)
  )
    return;
  const time = Date.parse(at);
  if (
    Number.isFinite(time) &&
    new Date(time).toISOString() === at.replace("Z", ".000Z")
  )
    return time;
}

function https(value: unknown) {
  try {
    const url = new URL(string(value));
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export async function loadPublisherInstallCounts(): Promise<
  ReadonlyMap<string, number>
> {
  const raw = record(
    JSON.parse(
      await invoke<string>("plugin_marketplace_catalog", { feed: "installs" }),
    ),
  );
  const now = Date.now();
  const start = Date.parse(string(raw.collectionStartedAt));
  const generated = Date.parse(string(raw.generatedAt));
  const day = 24 * 60 * 60 * 1000;
  if (
    raw.schemaVersion !== 1 ||
    raw.metric !== "people-with-marketplace-install" ||
    !Number.isFinite(start) ||
    !Number.isFinite(generated) ||
    start > generated ||
    generated > now + day ||
    generated < now - 7 * day
  ) {
    return new Map();
  }

  const counts = new Map<string, number>();
  for (const [id, value] of Object.entries(record(raw.counts))) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      counts.set(id, value);
    }
  }
  return counts;
}

function publisherImage(value: unknown) {
  return listingImageUrl(https(value));
}

export async function loadPublisherCatalog(): Promise<
  PublisherMarketplaceListing[]
> {
  const raw = record(
    JSON.parse(await invoke<string>("plugin_marketplace_catalog")),
  );
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.plugins))
    throw new Error("Invalid plugin catalog");
  const listings = new Map<string, PublisherMarketplaceListing>();
  for (const value of raw.plugins) {
    const item = record(value);
    const slug = string(item.slug);
    const name = string(item.name);
    if (!slugPattern.test(slug) || !name || listings.has(slug)) continue;
    try {
      const { url, sha256 } = record(item.artifact);
      const artifact = parsePluginLinkSource({ id: item.id, url, sha256 });
      if (!("url" in artifact)) continue;
      const demo = record(item.demo);
      const owners = record(item.owners);
      // A publisher's owner identifier may be a directory username.
      const githubOwners = record(owners.github);
      const links = record(item.links);
      const maintainers = Array.isArray(owners.people)
        ? [
            ...new Set(
              owners.people
                .map((person) => string(person).trim())
                .filter(Boolean),
            ),
          ].map((name) => {
            const github = Object.hasOwn(githubOwners, name)
              ? string(githubOwners[name])
              : "";
            return { name, ...(githubLogin.test(github) && { github }) };
          })
        : [];
      const setup = new Map<string, PublisherSetupStep>();
      if (Array.isArray(item.setup)) {
        for (const value of item.setup) {
          const step = record(value);
          const title = string(step.title).trim();
          const detail = string(step.detail).trim();
          const command = string(step.command).trim();
          if (!title) continue;
          const instruction = { title, detail, ...(command && { command }) };
          setup.set(JSON.stringify(instruction), instruction);
        }
      }
      const artwork =
        publisherImage(record(demo.poster).url) ??
        publisherImage(record(demo.preview).url);
      const screenshots = new Map<string, { url: string; caption: string }>();
      if (Array.isArray(demo.screenshots)) {
        for (const value of demo.screenshots) {
          const shot = record(value);
          const url = publisherImage(shot.url);
          if (url && url !== artwork && !screenshots.has(url)) {
            screenshots.set(url, { url, caption: string(shot.caption) });
          }
        }
      }
      const lifecycle = record(item.lifecycle);
      listings.set(slug, {
        firstPublished: catalogEventTime(lifecycle.firstPublished),
        latestRelease: catalogEventTime(lifecycle.latestRelease),
        slug,
        name,
        tagline: string(item.tagline),
        description: string(item.description),
        category: string(item.category).trim(),
        browseCategory: string(item.browseCategory).trim(),
        owner: string(owners.team).trim(),
        maintainers,
        docsUrl: https(links.docs),
        sourceUrl: https(links.source),
        setup: [...setup.values()],
        artifact,
        logo:
          publisherImage(item.logo) ?? publisherImage(record(item.logo).url),
        demo: https(record(demo.video).url),
        artwork,
        screenshots: [...screenshots.values()],
      });
    } catch {
      // Only listings with a published, pinned install source are actionable.
    }
  }
  if (raw.plugins.length && !listings.size)
    throw new Error("The catalog has no installable listings");
  return [...listings.values()];
}
