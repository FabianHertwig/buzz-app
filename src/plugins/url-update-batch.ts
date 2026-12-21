import { comparePackagePin } from "./installed-packages";
import type { UrlPluginInstallSource } from "./installer";
import type { PluginManager } from "./manager";
import { samePluginRelease } from "./same-release";
import type {
  ConfigurationState,
  ImportPreview,
  PluginInfo,
  ReviewedGitUpdate,
  ReviewedUrlUpdate,
} from "./types";

export const MAX_URL_UPDATES = 32;
export type UrlPluginUpdateOffer = UrlPluginInstallSource &
  Readonly<{ installedSha256: string }>;
/**
 * A release of an installed Git plugin at an exact commit, from the repository
 * and folder it was installed from. The reference may differ from the saved one.
 */
export type GitPluginUpdateOffer = Readonly<{
  id: string;
  repository: string;
  reference: string;
  path?: string;
  commit: string;
  /** The installed revision this update replaces. */
  installedRevision: string;
}>;
export type PluginUpdateOffer = UrlPluginUpdateOffer | GitPluginUpdateOffer;
export const isGitUpdateOffer = (
  offer: PluginUpdateOffer,
): offer is GitPluginUpdateOffer => "repository" in offer;
export type PluginUpdateBatchOutcome =
  | "completed"
  | "cancelled"
  | "unavailable";
/** A review outcome and, after confirmation, only the package updates Buzz confirmed. */
export type PluginUpdateBatchResult =
  | Readonly<{ outcome: "completed"; updatedIds: readonly string[] }>
  | Readonly<{ outcome: Exclude<PluginUpdateBatchOutcome, "completed"> }>;
type Plugins = Pick<
  PluginManager,
  "snapshot" | "imports" | "installImport" | "readCurrentConfiguration"
>;
type Candidate = ImportPreview["candidates"][number];
type ReadyRow = { installed: PluginInfo; candidate: Candidate } & (
  | { offer: UrlPluginUpdateOffer; baseline: ReviewedUrlUpdate }
  | { offer: GitPluginUpdateOffer; baseline: ReviewedGitUpdate }
);
type BlockedRow = { offer: PluginUpdateOffer; name: string; reason: string };
type Result = { row: ReadyRow } & (
  | { status: "updated" }
  | { status: "not-updated" | "unconfirmed"; reason: string }
);
type BatchOrigin = { name: string; id?: string };
type View = {
  origin: BatchOrigin;
  focus: HTMLElement | null;
  container: HTMLElement | null;
} & (
  | { stage: "checking"; position: number; count: number }
  | { stage: "review"; rows: readonly (ReadyRow | BlockedRow)[] }
  | { stage: "updating"; position: number; count: number; name: string }
  | { stage: "done"; results: readonly Result[] }
);

const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const installedById = (
  configuration: ConfigurationState | undefined,
  id: string,
) => {
  if (configuration?.status !== "ready") return;
  const matches = configuration.catalog.plugins.filter(
    (plugin) => plugin.manifest.id === id,
  );
  return matches.length === 1 ? matches[0] : undefined;
};

// Native holds a single prepared preview. Keep only the reviewed metadata;
// restage the same bytes after confirmation and always release the owned token.
async function withPreview<T>(
  imports: NonNullable<Plugins["imports"]>,
  row: Pick<ReadyRow, "offer" | "baseline">,
  use: (candidate: Candidate, token: string) => T | Promise<T>,
) {
  const preview =
    "url" in row.offer
      ? await imports.url(
          row.offer.url,
          row.offer.sha256,
          row.baseline as ReviewedUrlUpdate,
        )
      : await imports.git(
          row.offer.repository,
          row.offer.reference,
          undefined,
          {
            commit: row.offer.commit,
            path: (row.baseline as ReviewedGitUpdate).installed.path,
          },
          row.baseline as ReviewedGitUpdate,
        );
  if (!preview) throw new Error("Couldn’t read this plugin update.");
  try {
    // A reviewed native preview has already checked the ID, path, digest
    // and publisher. Check the source and that there is one row to render.
    const candidates =
      "url" in row.offer
        ? preview.candidates
        : preview.candidates.filter(
            (item) =>
              item.manifest.id === row.offer.id &&
              item.path === (row.baseline as ReviewedGitUpdate).installed.path,
          );
    const [candidate] = candidates;
    if (
      !candidate ||
      candidates.length !== 1 ||
      ("url" in row.offer
        ? preview.source !== new URL(row.offer.url).href
        : preview.commit?.toLowerCase() !== row.offer.commit)
    )
      throw new Error(
        "url" in row.offer
          ? "The download isn't the plugin update you selected."
          : "The repository isn't the plugin update you selected.",
      );
    return await use(candidate, preview.token);
  } finally {
    await imports.discard(preview.token).catch(() => {});
  }
}

const samePath = (a: string | undefined, b: string | undefined) =>
  (a || ".") === (b || ".");

async function reviewGitRow(
  plugins: Plugins,
  imports: NonNullable<Plugins["imports"]>,
  offer: GitPluginUpdateOffer,
): Promise<ReadyRow | BlockedRow> {
  const installed = installedById(plugins.snapshot().configuration, offer.id);
  const source = installed?.updateSource;
  const name = installed?.manifest.name ?? offer.id;
  if (
    installed?.source !== "external" ||
    installed.error !== null ||
    !source ||
    !("repository" in source) ||
    installed.revision !== offer.installedRevision
  )
    return {
      offer,
      name,
      reason:
        "The installed plugin changed or wasn't installed from Git. Check for updates again.",
    };
  if (!samePath(source.path, offer.path))
    return {
      offer,
      name,
      reason: "This update is in a different folder. Update it on its own.",
    };
  if (
    source.reference === offer.reference &&
    source.commit?.toLowerCase() === offer.commit
  )
    return { offer, name, reason: "This release is already installed." };
  const baseline: ReviewedGitUpdate = {
    id: offer.id,
    installed: { ...source },
    installedRevision: installed.revision,
  };
  try {
    const candidate = await withPreview(
      imports,
      { offer, baseline },
      (candidate) => candidate,
    );
    // A signature-only release keeps the revision, so compare the publisher too.
    if (samePluginRelease(candidate, installed))
      return { offer, name, reason: "This release is already installed." };
    return { offer, installed, baseline, candidate };
  } catch (error) {
    return { offer, name, reason: reasonOf(error) };
  }
}

async function reviewRow(
  plugins: Plugins,
  imports: NonNullable<Plugins["imports"]>,
  offer: PluginUpdateOffer,
  origin: BatchOrigin,
): Promise<ReadyRow | BlockedRow> {
  if (offer.id === origin.id)
    return {
      offer,
      name: origin.name,
      reason: "A plugin can't request its own update in a batch.",
    };
  if (isGitUpdateOffer(offer)) return reviewGitRow(plugins, imports, offer);
  const installed = installedById(plugins.snapshot().configuration, offer.id);
  const pin = comparePackagePin(installed, offer.sha256);
  const name = installed?.manifest.name ?? offer.id;
  if (!installed || pin?.installed.sha256 !== offer.installedSha256)
    return {
      offer,
      name,
      reason:
        installed?.hasSignature || installed?.publisher != null
          ? "This download is unsigned and can't replace a signed plugin."
          : "The installed plugin changed or isn't a pinned package. Check for updates again.",
    };
  if (pin.current)
    return { offer, name, reason: "This package is already installed." };
  const baseline = {
    id: offer.id,
    installed: { ...pin.installed },
    sha256: offer.sha256,
  };
  try {
    const candidate = await withPreview(
      imports,
      { offer, baseline },
      (candidate) => candidate,
    );
    // Also validate the stored URL before the UI presents the old origin.
    new URL(pin.installed.url);
    return { offer, installed, baseline, candidate };
  } catch (error) {
    return { offer, name, reason: reasonOf(error) };
  }
}

/** Whether `installed` is exactly the reviewed package, before or after the update. */
function isInstalled(
  installed: PluginInfo | undefined,
  row: ReadyRow,
  when: "before" | "after",
  candidate?: Candidate,
) {
  if ("url" in row.offer) {
    const baseline = row.baseline as ReviewedUrlUpdate;
    const { url, sha256 } =
      when === "before"
        ? baseline.installed
        : { url: new URL(row.offer.url).href, sha256: row.offer.sha256 };
    const pin = comparePackagePin(installed, sha256);
    return !!pin?.current && pin.installed.url === url;
  }
  const source = installed?.updateSource;
  if (!installed || !source || !("repository" in source)) return false;
  if (when === "before") {
    const { installed: old, installedRevision } =
      row.baseline as ReviewedGitUpdate;
    return (
      installed.revision === installedRevision &&
      source.repository === old.repository &&
      source.reference === old.reference &&
      source.path === old.path &&
      source.commit === old.commit
    );
  }
  return (
    installed.revision === candidate?.revision &&
    source.reference === row.offer.reference &&
    source.commit?.toLowerCase() === row.offer.commit
  );
}

async function applyRow(
  plugins: Plugins,
  imports: NonNullable<Plugins["imports"]>,
  row: ReadyRow,
  isCurrent: () => boolean,
): Promise<Result> {
  let attempted = false;
  const checkReview = () => {
    if (!isCurrent() || plugins.snapshot().busy)
      throw new Error(
        "The review ended or another plugin operation started. Check for updates again.",
      );
  };
  try {
    checkReview();
    return await withPreview<Result>(imports, row, async (candidate, token) => {
      checkReview();
      attempted = true;
      if (!(await plugins.installImport(token, candidate.path))) {
        const reason =
          plugins.snapshot().error ??
          "Check Manage plugins for the installed version.";
        // A false result can also mean Buzz lost the native result. Only a
        // fresh read of the exact old package can separate refusal from doubt.
        const installed = installedById(
          await plugins.readCurrentConfiguration(),
          row.offer.id,
        );
        return {
          row,
          status: isInstalled(installed, row, "before")
            ? "not-updated"
            : "unconfirmed",
          reason,
        };
      }
      const installed = installedById(
        plugins.snapshot().configuration,
        row.offer.id,
      );
      if (!isInstalled(installed, row, "after", candidate))
        throw new Error("Check Manage plugins for the installed version.");
      return { row, status: "updated" };
    });
  } catch (error) {
    return {
      row,
      status: attempted ? "unconfirmed" : "not-updated",
      reason: reasonOf(error),
    };
  }
}

/** A host-owned request/review, not an installer or approval handle for plugins. */
export function createUrlUpdateBatchRequests(
  hold: () => (() => void) | undefined,
  reviewRevision: () => number,
) {
  let view: View | undefined;
  let close: (() => void) | undefined;
  let onDetach: (() => void) | undefined;
  let confirm: ((ids: readonly string[]) => void) | undefined;
  const listeners = new Set<() => void>();
  const show = (next: View | undefined) => {
    view = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        if (next) throw error;
        // A broken observer must not prevent the rest from seeing the close.
        console.error("Plugin update review close listener failed", error);
      }
    }
  };
  return {
    snapshot: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        // A host teardown cancels review; a confirmed write still settles.
        queueMicrotask(() => {
          if (!listeners.size) onDetach?.();
        });
      };
    },
    close: () => close?.(),
    confirm: (ids: readonly string[]) => confirm?.(ids),
    request(
      plugins: Plugins,
      offers: readonly PluginUpdateOffer[],
      origin: BatchOrigin,
      lifetime: (end: () => void) => () => void,
      container: HTMLElement | null = null,
    ): Promise<PluginUpdateBatchResult> {
      const imports = plugins.imports;
      if (!imports || !listeners.size || plugins.snapshot().busy)
        return Promise.resolve({ outcome: "unavailable" });
      const release = hold();
      if (!release) return Promise.resolve({ outcome: "unavailable" });
      const revision = reviewRevision();
      const isCurrent = () => revision === reviewRevision();
      const focused = document.activeElement;
      const chrome = {
        origin,
        container,
        focus: focused instanceof HTMLElement ? focused : null,
      };
      return new Promise((resolve) => {
        const results: Result[] = [];
        let stop: (() => void) | undefined;
        let preparing = true;
        let cancelled = false;
        let confirmed = false;
        let detached = false;
        let finished = false;
        const finish = (outcome: PluginUpdateBatchOutcome) => {
          if (finished) return;
          finished = true;
          close = undefined;
          onDetach = undefined;
          confirm = undefined;
          for (const cleanup of [() => show(undefined), stop, release]) {
            try {
              cleanup?.();
            } catch (error) {
              console.error("Plugin update review cleanup failed", error);
            }
          }
          resolve(
            outcome === "completed"
              ? {
                  outcome,
                  updatedIds: results.flatMap(({ row, status }) =>
                    status === "updated" ? [row.offer.id] : [],
                  ),
                }
              : { outcome },
          );
        };
        const fail = (error: unknown) => {
          console.error("Plugin update review failed", error);
          // Confirmation can have issued writes even if the review UI failed.
          finish(
            confirmed ? "completed" : cancelled ? "cancelled" : "unavailable",
          );
        };
        const cancel = () => {
          if (cancelled || confirmed || finished) return;
          cancelled = true;
          // Hide the dialog now, but don't admit another review while an
          // in-flight native preview still owns the slot.
          if (preparing) show(undefined);
          else finish("cancelled");
        };
        close = cancel;
        onDetach = () => {
          detached = true;
          close?.();
        };
        try {
          stop = lifetime(cancel);
        } catch {
          finish("unavailable");
          return;
        }
        if (cancelled) {
          finish("cancelled");
          return;
        }
        void (async () => {
          const rows: (ReadyRow | BlockedRow)[] = [];
          for (const [index, offer] of offers.entries()) {
            if (cancelled || !isCurrent()) break;
            show({
              ...chrome,
              stage: "checking",
              position: index + 1,
              count: offers.length,
            });
            if (cancelled || !isCurrent()) break;
            rows.push(await reviewRow(plugins, imports, offer, origin));
          }
          preparing = false;
          if (cancelled || !isCurrent()) {
            finish(cancelled ? "cancelled" : "unavailable");
            return;
          }
          show({ ...chrome, stage: "review", rows });
          if (finished) return;
          confirm = (ids) => {
            if (cancelled || confirmed || plugins.snapshot().busy) return;
            if (!isCurrent()) {
              finish("unavailable");
              return;
            }
            const chosen = new Set(ids);
            const targets = rows.filter(
              (row): row is ReadyRow =>
                "candidate" in row && chosen.has(row.offer.id),
            );
            if (!targets.length || chosen.size !== targets.length) return;
            confirmed = true;
            void (async () => {
              for (const [index, row] of targets.entries()) {
                show({
                  ...chrome,
                  stage: "updating",
                  position: index + 1,
                  count: targets.length,
                  name: row.installed.manifest.name,
                });
                results.push(
                  detached
                    ? {
                        row,
                        status: "not-updated",
                        reason: "The Buzz review was closed.",
                      }
                    : await applyRow(
                        plugins,
                        imports,
                        row,
                        () => !detached && isCurrent(),
                      ),
                );
              }
              close = () => finish("completed");
              if (listeners.size) show({ ...chrome, stage: "done", results });
              else finish("completed");
            })().catch(fail);
          };
        })().catch(fail);
      });
    },
  };
}
