import { useReducedMotion } from "motion/react";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type PublisherMarketplaceListing,
  publisherCatalogEnabled,
  matchesPublisherRelease,
  publisherCatalogName,
} from "../features/marketplace/publisher-catalog";
import { installedPackages } from "../plugins/installed-packages";
import type { PageNavigation } from "../features/navigation/service";
import type { UrlPluginSource } from "../features/navigation/targets";
import type { PluginManager } from "../plugins/manager";
import type { ConfigurationState } from "../plugins/types";
import { behindModal } from "../shared/design-system/overlayLayer";
import { Button } from "../shared/design-system/ui/Button";
import {
  PluginProductDialog,
  PluginSetupDialog,
  pluginSetup,
  type PluginSetup,
} from "../features/marketplace/PluginProductDialog";
import { LoadingRegion } from "../shared/design-system/ui/LoadingRegion";
import { UrlPluginInstallReview } from "./ManagedPlugins";
import { PluginDetailHeader } from "./PluginDetailHeader";
import {
  PublisherPluginOverview,
  usePublisherCatalog,
} from "./PublisherMarketplace";
import styles from "./Settings.module.css";

export type LinkedInstalledDetails = {
  id: string;
  publisher: ReturnType<typeof usePublisherCatalog>;
  container: HTMLElement;
  onClose(): void;
};

export function LinkedPluginOverview({
  navigation,
  source: pinned,
  slug,
  plugins,
  configuration,
  container,
  holdReview,
  onClose,
  onManage,
  renderInstalled,
}: {
  navigation: PageNavigation | undefined;
  renderInstalled(details: LinkedInstalledDetails): ReactNode;
  plugins: PluginManager;
  configuration: ConfigurationState;
  container: HTMLElement;
  holdReview: () => () => void;
  onClose: () => void;
  onManage: (id: string) => void;
} & (
  | { source: UrlPluginSource; slug?: never }
  | { slug: string; source?: never }
)) {
  useLayoutEffect(() => {
    navigation?.complete({ status: "opened" });
  }, [navigation]);
  const data = usePublisherCatalog(publisherCatalogEnabled);
  const [setup, setSetup] = useState<PluginSetup>();
  const [review, setReview] = useState<{
    source: UrlPluginSource;
    listing: PublisherMarketplaceListing | undefined;
  }>();
  const content = useRef<HTMLDivElement>(null);
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const contentRef = useCallback((node: HTMLDivElement | null) => {
    content.current = node;
    setElement(node);
  }, []);
  const loadingHeight = useRef<number>(undefined);
  const reducedMotion = useReducedMotion();
  const returningToOverview = useRef(false);
  const catalog =
    configuration.status === "ready" ? configuration.catalog : undefined;
  const loading =
    configuration.status === "loading" ||
    (publisherCatalogEnabled && !data.listings && !data.unavailable);
  useLayoutEffect(() => {
    if (!element) return;
    if (loading) {
      const measure = () => {
        loadingHeight.current = element.offsetHeight;
      };
      measure();
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    }

    const from = loadingHeight.current;
    loadingHeight.current = undefined;
    const to = element.offsetHeight;
    if (!from || from === to || reducedMotion || !element.animate) return;
    const easing = getComputedStyle(element).getPropertyValue("--easing-enter");
    const animation = element.animate(
      [
        { height: `${from}px`, overflow: "clip" },
        { height: `${to}px`, overflow: "clip" },
      ],
      { duration: 240, easing: easing.trim() || "ease-out" },
    );
    return () => animation.cancel();
  }, [element, loading, reducedMotion]);
  // A publisher can describe an older release at the same content-addressed
  // location. Checkout still uses the link's original URL and digest.
  const exact = pinned
    ? data.listings?.filter((item) => matchesPublisherRelease(item, pinned))
    : undefined;
  let listing = pinned
    ? (exact?.[0] ??
      data.listings?.find(
        ({ artifact }) =>
          artifact.id === pinned.id &&
          artifact.url.includes(artifact.sha256) &&
          artifact.url.replace(artifact.sha256, pinned.sha256) === pinned.url,
      ))
    : data.listings?.find((item) => item.slug === slug);
  // The shared pin identifies the download, but not which slug supplied setup.
  if (listing && exact && exact.length > 1) {
    const { setup: _setup, ...metadata } = listing;
    listing = metadata;
  }
  const source = pinned ?? listing?.artifact;
  const installed =
    source &&
    catalog?.plugins.find(({ manifest }) => manifest.id === source.id);
  const installedSource = installed?.updateSource;
  const current =
    source &&
    installedSource &&
    "url" in installedSource &&
    installedSource.url === source.url &&
    installedSource.sha256 === source.sha256;
  // Once this visit opens the installed release, follow its updates. A fresh
  // visit to a different pin still reviews the original linked release.
  const [followInstalled, setFollowInstalled] = useState(false);
  useLayoutEffect(() => {
    if (pinned && current) setFollowInstalled(true);
  }, [pinned, current]);
  if (setup)
    return (
      <PluginSetupDialog
        setup={setup}
        container={container}
        visit
        enabled={
          catalog?.plugins.find(({ manifest }) => manifest.id === setup.id)
            ?.enabled
        }
        onDone={onClose}
        onDetails={() => setSetup(undefined)}
      />
    );
  // An explicit pin for a different release must still open its own review.
  const showInstalled =
    installed &&
    ((followInstalled && !listing) ||
      (listing &&
        (!pinned || current || followInstalled) &&
        installedPackages(
          [installed],
          undefined,
          data.listings ?? [],
          false,
        ).matched.get(installed.manifest.id) === listing));
  const manage = current || (!pinned && !!installed);
  const action = (
    <Button
      variant="prominent"
      size="sm"
      disabled={!source || !catalog || (!manage && !plugins.imports)}
      data-plugin-install-action=""
      onClick={() => {
        if (!source) return;
        if (manage) {
          onManage(source.id);
          return;
        }
        setReview({ source, listing });
      }}
    >
      {manage ? "Manage" : installed ? "Update" : "Install"}
    </Button>
  );
  if (review && catalog) {
    const published =
      review.listing && matchesPublisherRelease(review.listing, review.source);
    return (
      <UrlPluginInstallReview
        plugins={plugins}
        catalog={catalog}
        busy={plugins.snapshot().busy}
        source={review.source}
        requester={published ? publisherCatalogName : "A link"}
        holdReview={holdReview}
        productDialog={container}
        visit
        returnFocus={() => null}
        onInstalled={() =>
          setSetup(
            pluginSetup(
              review.source.id,
              review.listing && !published
                ? { name: review.listing.name }
                : review.listing,
            ),
          )
        }
        onOpenInstalled={onManage}
        onClose={() => {
          returningToOverview.current = true;
          setReview(undefined);
        }}
      />
    );
  }
  return (
    <PluginProductDialog
      open
      title="Plugin details"
      placement="inline"
      size="medium"
      chromeSpacing="padded"
      container={container}
      visit
      initialFocus={() =>
        (returningToOverview.current &&
          content.current?.querySelector<HTMLElement>(
            "[data-plugin-install-action]",
          )) ||
        content.current
      }
      onEscape={() => behindModal(content.current)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div
        ref={contentRef}
        data-plugin-product=""
        className={`grid content-start gap-4 outline-none ${styles.linkedPluginOverview}`}
        tabIndex={-1}
      >
        {loading ? (
          <LoadingRegion
            pending
            label="Loading plugin details…"
            statusVisibility="screen-reader"
          >
            <div className="grid gap-4" aria-hidden="true">
              <div className={styles.publisherProductHero} data-media="">
                <div className="grid content-start gap-4">
                  <div className={styles.pluginAsideIdentity}>
                    <span className={styles.publisherPluginIcon} />
                    <span
                      className={`${styles.publisherSkeletonBlock} h-5 w-3/4`}
                    />
                    <span
                      className={`${styles.publisherSkeletonBlock} h-4 w-5/6`}
                    />
                  </div>
                  <span
                    className={`${styles.publisherSkeletonBlock} h-8 w-20`}
                    data-action=""
                  />
                </div>
                <span
                  className={`${styles.publisherSkeletonBlock} ${styles.pluginDemoPlaceholder}`}
                />
              </div>
              <div className="grid gap-2">
                <span
                  className={`${styles.publisherSkeletonBlock} h-4 w-1/3`}
                />
                <span
                  className={`${styles.publisherSkeletonBlock} h-4 w-full`}
                />
                <span
                  className={`${styles.publisherSkeletonBlock} h-4 w-5/6`}
                />
              </div>
            </div>
          </LoadingRegion>
        ) : showInstalled ? (
          renderInstalled({
            id: installed.manifest.id,
            publisher: data,
            container,
            onClose,
          })
        ) : listing && catalog ? (
          <PublisherPluginOverview
            key={listing.slug}
            installed={!!installed}
            listing={listing}
            pinned={pinned}
            action={action}
          />
        ) : (
          <>
            <PluginDetailHeader
              name={installed?.manifest.name ?? source?.id ?? slug ?? "Plugin"}
            />
            {source && (
              <p className="m-0 break-all text-body-sm text-secondary">
                {source.url}
              </p>
            )}
            {data.unavailable && (
              <div className="flex flex-wrap items-center gap-2">
                <p className="m-0 text-body-sm text-secondary" role="status">
                  Couldn’t load the Marketplace catalog.
                </p>
                <Button variant="subtle" size="sm" onClick={data.retryCatalog}>
                  Retry
                </Button>
              </div>
            )}
            {!source && !data.unavailable && (
              <p role="status">
                This listing is absent from the current catalog.
              </p>
            )}
            {source && !plugins.imports && (
              <p role="status">
                Plugin installation is available in the Buzz app.
              </p>
            )}
            {source && <div>{action}</div>}
          </>
        )}
      </div>
    </PluginProductDialog>
  );
}
