import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  installedPackages,
  type InstalledPackage,
} from "../plugins/installed-packages";
import { publisherCatalogName } from "../features/marketplace/publisher-catalog";
import type { PluginInstallRequests } from "../plugins/installer";
import type { PluginManager } from "../plugins/manager";
import type { Catalog, ManagedPlugins } from "../plugins/types";
import {
  pluginUpdateCheck,
  type PluginUpdateChecks,
} from "../plugins/update-checks";
import { gitUpdateOffers } from "../plugins/git-update-offers";
import {
  MAX_URL_UPDATES,
  type GitPluginUpdateOffer,
} from "../plugins/url-update-batch";
import { ArrowsClockwiseIcon } from "../shared/design-system/icons";
import { Button } from "../shared/design-system/ui/Button";
import { IconButton } from "../shared/design-system/ui/IconButton";
import { useToastNotification } from "../shared/design-system/ui/Toast";
import { ManagedPluginReview } from "./ManagedPlugins";
import type { usePublisherCatalog } from "./PublisherMarketplace";

export function useInstalledPluginUpdates({
  plugins,
  catalog,
  managed,
  requests,
  publisher,
  checkPackages,
  active,
  busy,
  updateSnapshot,
  productHost,
  view,
}: {
  plugins: PluginManager;
  catalog: Catalog | undefined;
  managed: ManagedPlugins | undefined;
  requests: PluginInstallRequests | undefined;
  publisher: ReturnType<typeof usePublisherCatalog>;
  checkPackages: boolean;
  active: boolean;
  busy: boolean;
  updateSnapshot: ReturnType<PluginUpdateChecks["snapshot"]>;
  productHost: HTMLElement | null;
  view: string | undefined;
}) {
  const notify = useToastNotification();
  const [review, setReview] = useState<InstalledPackage>();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<"complete" | "partial" | "error">();
  const [preparing, setPreparing] = useState(false);
  const checkButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const session = useRef<AbortController | null>(null);
  const hold = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    // A catalog response must not open a review over a different listing or tab.
    if (!view) return;
    const controller = new AbortController();
    setReview(undefined);
    setResult(undefined);
    setChecking(false);
    setPreparing(false);
    session.current = controller;
    return () => {
      controller.abort();
      hold.current?.();
      hold.current = undefined;
    };
  }, [view]);
  const packages = useMemo(
    () =>
      installedPackages(
        catalog?.plugins ?? [],
        managed,
        publisher.listings ?? [],
        checkPackages,
      ),
    [catalog, managed, publisher.listings, checkPackages],
  );

  async function check() {
    const signal = session.current?.signal;
    if (!requests || !signal || checking) return;
    setChecking(true);
    setResult(undefined);
    try {
      const [native, listings] = await Promise.all([
        requests.updates.refresh(),
        checkPackages ? publisher.refresh() : [],
      ]);
      const partial =
        !listings ||
        (checkPackages &&
          installedPackages(catalog?.plugins ?? [], managed, listings)
            .incomplete) ||
        !["fresh", "disabled"].includes(native.status);
      if (!signal.aborted) setResult(partial ? "partial" : "complete");
    } catch {
      if (!signal.aborted) setResult("error");
    } finally {
      if (!signal.aborted) setChecking(false);
    }
  }

  async function open(
    items: InstalledPackage[],
    batch: boolean,
    opener: HTMLElement | null,
    git: readonly GitPluginUpdateOffer[] = [],
  ) {
    const signal = session.current?.signal;
    if (
      !requests ||
      !signal ||
      preparing ||
      busy ||
      (!items.length && !git.length)
    )
      return;
    trigger.current = opener;
    setPreparing(true);
    setResult(undefined);
    try {
      // Git rows are rechecked by the review itself; only packages need the listing.
      const listings = items.length ? await publisher.refresh() : [];
      if (signal.aborted) return;
      const state = plugins.snapshot();
      const config = state.configuration;
      if (
        !listings ||
        state.busy ||
        config.status !== "ready" ||
        state.refreshError
      ) {
        notify(
          "Couldn’t verify these plugins. Check for updates again.",
          "error",
        );
        return;
      }
      const fresh = installedPackages(
        config.catalog.plugins,
        config.managed,
        listings,
      );
      for (const { artifact, installed } of items) {
        const latest = (
          artifact.sha256 === installed.sha256 ? fresh.current : fresh.updates
        ).get(artifact.id);
        if (
          !latest ||
          latest.artifact.url !== artifact.url ||
          latest.artifact.sha256 !== artifact.sha256 ||
          latest.installed.url !== installed.url ||
          latest.installed.sha256 !== installed.sha256
        ) {
          notify(
            "The listing or installation changed. Check for updates again.",
            "info",
          );
          return;
        }
      }
      if (!batch) {
        hold.current = requests.tryHoldReview();
        if (!hold.current) {
          notify("Close the other plugin review and try again.", "info");
          return;
        }
        setReview(items[0]);
        return;
      }
      const { outcome } = await requests.urlUpdates.request(
        plugins,
        [
          ...items.map(({ artifact, installed }) => ({
            ...artifact,
            installedSha256: installed.sha256,
          })),
          ...git,
        ],
        {
          name: !git.length
            ? publisherCatalogName
            : items.length
              ? `${publisherCatalogName} and Git repositories`
              : "Git repositories",
        },
        (close) => {
          signal.addEventListener("abort", close);
          return () => signal.removeEventListener("abort", close);
        },
        productHost,
      );
      if (!signal.aborted && outcome === "unavailable")
        notify(
          "Couldn’t start the review. Close any other plugin review and try again.",
          "error",
        );
    } finally {
      if (!signal.aborted) setPreparing(false);
    }
  }

  const checks = result
    ? catalog?.plugins.map((plugin) =>
        pluginUpdateCheck(updateSnapshot, plugin),
      )
    : undefined;
  function statusText() {
    if (preparing) return "Checking packages…";
    if (checking) return null;
    if (checkPackages && publisher.unavailable)
      return "Couldn’t refresh the publisher catalog. Check for updates again.";
    if (result === "error") return "Couldn’t check for updates. Try again.";
    if (!result) return null;
    if (
      result === "partial" ||
      managed?.status === "unavailable" ||
      checks?.some((check) => check?.error)
    )
      return "Some plugins couldn’t be checked. Try again.";
    if (checks?.some((check) => check?.checking))
      return "Checking saved sources…";
    return null;
  }
  const message = statusText();
  const checked = result === "complete" && !message;
  useEffect(() => {
    if (!checked) return;
    const timeout = window.setTimeout(() => setResult(undefined), 1500);
    return () => window.clearTimeout(timeout);
  }, [checked]);
  const offers = [...packages.updates.values()].slice(0, MAX_URL_UPDATES);
  const allGitOffers = useMemo(
    () => gitUpdateOffers(catalog?.plugins ?? [], updateSnapshot, managed),
    [catalog, updateSnapshot, managed],
  );
  const gitOffers = allGitOffers.slice(0, MAX_URL_UPDATES - offers.length);
  const total = packages.updates.size + allGitOffers.length;
  const showControls = active && requests && plugins.imports;
  const disabled = busy || checking || preparing;
  return {
    ...packages,
    disabled,
    review: (item: InstalledPackage, opener: HTMLElement | null) =>
      void open([item], false, opener),
    checking,
    checked,
    checkButton: showControls && (
      <IconButton
        ref={checkButton}
        icon={<ArrowsClockwiseIcon size={16} aria-hidden="true" />}
        aria-label="Check for plugin updates"
        title="Check for plugin updates"
        hint="familiar"
        loading={checking}
        disabled={busy || preparing}
        onClick={check}
      />
    ),
    selectButton: showControls && offers.length + gitOffers.length > 0 && (
      <Button
        size="sm"
        disabled={disabled}
        onClick={(event) =>
          void open(offers, true, event.currentTarget, gitOffers)
        }
      >
        Select updates…
      </Button>
    ),
    status: active && (
      <>
        <div role="status" className="text-caption text-secondary empty:hidden">
          {message}
        </div>
        {total > MAX_URL_UPDATES && (
          <p className="text-caption text-secondary">
            Select updates reviews the first {MAX_URL_UPDATES} plugins. You can
            update the others individually.
          </p>
        )}
      </>
    ),
    dialog: review && catalog && (
      <ManagedPluginReview
        productDialog={productHost ?? undefined}
        plugins={plugins}
        catalog={catalog}
        busy={busy}
        source={publisherCatalogName}
        entry={{ ...review.artifact, state: "outdated" }}
        reviewedUpdate={{
          id: review.artifact.id,
          installed: review.installed,
          sha256: review.artifact.sha256,
        }}
        returnFocus={() =>
          // A successful update removes its trigger while the listing stays open.
          trigger.current?.isConnected
            ? trigger.current
            : (productHost?.querySelector<HTMLElement>(
                "[data-plugin-product]",
              ) ?? checkButton.current)
        }
        onClose={() => {
          hold.current?.();
          hold.current = undefined;
          setReview(undefined);
        }}
      />
    ),
  };
}
