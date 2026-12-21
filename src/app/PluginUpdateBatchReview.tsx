import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PluginInstallRequests } from "../plugins/installer";
import type { PluginManager } from "../plugins/manager";
import { Accordion } from "../shared/design-system/ui/Accordion";
import { Button } from "../shared/design-system/ui/Button";
import { Checkbox } from "../shared/design-system/ui/Checkbox";
import { Dialog } from "../shared/design-system/ui/Dialog";
import {
  PluginAccessReview,
  pluginAccessIncreases,
  useAgentEnvReview,
} from "./PluginAccessReview";
import type { EnvNamesState } from "../bundled/agents/agent-env";

type Batch = PluginInstallRequests["urlUpdates"];
type Review = Extract<
  NonNullable<ReturnType<Batch["snapshot"]>>,
  { stage: "review" }
>;
type ReadyRow = Extract<Review["rows"][number], { candidate: unknown }>;

function Access({
  row,
  deviceEnv,
  onRetryDeviceEnv,
}: {
  row: ReadyRow;
  deviceEnv: EnvNamesState;
  onRetryDeviceEnv: () => void;
}) {
  const [unchanged, showUnchanged] = useState(false);
  return (
    <>
      {"url" in row.offer ? (
        <p className="mt-0 mb-4 text-body-sm break-all">
          Download: <code>{row.offer.url}</code>. Buzz verified the package
          hash, but the package has no publisher signature.
        </p>
      ) : (
        <p className="mt-0 mb-4 text-body-sm break-all">
          Repository: <code>{row.offer.repository}</code> at{" "}
          <code>{row.offer.reference}</code>, commit{" "}
          <code>{row.offer.commit.slice(0, 12)}</code>.{" "}
          {row.candidate.publisher
            ? `Signed by ${row.candidate.publisher}.`
            : "The plugin has no publisher signature."}
        </p>
      )}
      <PluginAccessReview
        manifest={row.candidate.manifest}
        previousManifest={row.installed.manifest}
        onShowUnchanged={() => showUnchanged(!unchanged)}
        deviceEnv={deviceEnv}
        onRetryDeviceEnv={onRetryDeviceEnv}
      />
      {unchanged && (
        <PluginAccessReview
          manifest={row.candidate.manifest}
          previousManifest={row.installed.manifest}
          unchangedOnly
          deviceEnv={deviceEnv}
          onRetryDeviceEnv={onRetryDeviceEnv}
        />
      )}
    </>
  );
}

/** "old → new" when a download moves to another origin; Git updates keep their repository. */
function downloadHost(row: ReadyRow) {
  if (!("url" in row.offer) || !("url" in row.baseline.installed)) return;
  const from = new URL(row.baseline.installed.url);
  const to = new URL(row.offer.url);
  return from.origin === to.origin ? undefined : `${from.host} → ${to.host}`;
}

function unsignedNotice(rows: Review["rows"]) {
  const ready = rows.filter((row): row is ReadyRow => "candidate" in row);
  const downloads = ready.filter((row) => "url" in row.offer).length;
  if (downloads === 0) return "Only update plugins you trust.";
  return downloads === ready.length
    ? "These packages are unsigned. Only update plugins you trust."
    : "Some packages are unsigned. Only update plugins you trust.";
}

export function PluginUpdateBatchReview({
  batch,
  state,
  onUpdated,
}: {
  batch: Batch;
  state: ReturnType<PluginManager["snapshot"]>;
  onUpdated(ids: string[]): void;
}) {
  const current = useSyncExternalStore(batch.subscribe, batch.snapshot);
  const [view, setView] = useState(current);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const finish = useRef<HTMLButtonElement>(null);
  const progress = useRef<HTMLParagraphElement>(null);
  const stage = current?.stage;
  useLayoutEffect(() => {
    if (stage === "updating") progress.current?.focus();
    if (stage === "done") finish.current?.focus();
  }, [stage]);
  if (current && current !== view) {
    if (current.origin !== view?.origin) setSelected([]);
    setView(current);
  }
  const reviewRows = view?.stage === "review" ? view.rows : [];
  const reviewPairs = reviewRows.flatMap((row) =>
    "candidate" in row
      ? ([[row.candidate.manifest, row.installed.manifest]] as const)
      : [],
  );
  const selectedPairs = reviewRows.flatMap((row) =>
    "candidate" in row && selected.includes(row.offer.id)
      ? ([[row.candidate.manifest, row.installed.manifest]] as const)
      : [],
  );
  const { deviceEnv, onRetryDeviceEnv, awaitingDeviceEnv } = useAgentEnvReview(
    view?.stage === "review",
    reviewPairs,
    selectedPairs,
  );
  if (!view) return null;
  const container = view.container?.isConnected ? view.container : undefined;
  const rows = reviewRows;
  const choices = rows.map((row) => {
    if (!("candidate" in row)) return { row, routine: false };
    const newAccess = pluginAccessIncreases(
      row.candidate.manifest,
      row.installed.manifest,
    );
    const originChanged = downloadHost(row) !== undefined;
    return {
      row,
      routine: !newAccess && !originChanged,
      newAccess,
      originChanged,
    };
  });
  const routine = choices
    .filter((choice) => choice.routine)
    .map(({ row }) => row.offer.id);
  const selectedRoutine = routine.filter((id) => selected.includes(id)).length;
  const updating = view.stage === "updating";
  const close = () => {
    if (view.stage === "done")
      onUpdated(
        view.results
          .filter((item) => item.status === "updated")
          .map(({ row }) => row.offer.id),
      );
    batch.close();
  };
  return (
    <Dialog
      open={!!current}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onOpenChangeComplete={(open) => {
        if (!open && !batch.snapshot()) setView(undefined);
      }}
      title={
        view.stage === "done"
          ? "Plugin update results"
          : "Select plugin updates"
      }
      description={
        view.stage === "done"
          ? "Unchecked updates were not applied."
          : `Choose which updates from ${view.origin.name} to apply together. On/off settings are kept.${
              view.stage === "review"
                ? " Save unfinished forms and stop active plugin workers before you update. Updating an enabled plugin reloads it immediately."
                : ""
            }`
      }
      preventClose={updating}
      container={container}
      placement={container ? "inline" : undefined}
      size={container ? "medium" : "wide"}
      initialFocus={finish}
      finalFocus={() => (view.focus?.isConnected ? view.focus : null)}
      actions={
        <>
          {!updating && (
            <Button ref={finish} onClick={close}>
              {view.stage === "done" ? "Done" : "Cancel"}
            </Button>
          )}
          {view.stage === "review" &&
            rows.some((row) => "candidate" in row) && (
              <Button
                variant="prominent"
                disabled={!selected.length || state.busy || awaitingDeviceEnv}
                onClick={() => batch.confirm(selected)}
              >
                Update {selected.length}{" "}
                {selected.length === 1 ? "plugin" : "plugins"}
              </Button>
            )}
        </>
      }
    >
      {view.stage === "checking" && (
        <p className="m-0 text-body" role="status">
          Checking package {view.position} of {view.count}…
        </p>
      )}
      {view.stage === "updating" && (
        <p
          ref={progress}
          tabIndex={-1}
          className="m-0 text-body break-words"
          role="status"
        >
          Updating {view.name} ({view.position} of {view.count})…
        </p>
      )}
      {view.stage === "review" && (
        <>
          <p className="mt-0 mb-4 text-body-sm text-muted">
            {unsignedNotice(rows)}
          </p>
          {routine.length > 0 && (
            <Checkbox
              label="Select all"
              description="Only updates with no new declared access and no change of download origin."
              checked={selectedRoutine === routine.length}
              indeterminate={
                selectedRoutine > 0 && selectedRoutine !== routine.length
              }
              onCheckedChange={(checked) =>
                setSelected((previous) => {
                  const next = previous.filter((id) => !routine.includes(id));
                  return checked ? [...next, ...routine] : next;
                })
              }
            />
          )}
          <ul className="m-0 mt-4 flex list-none flex-col gap-4 p-0">
            {choices.map(({ row, newAccess, originChanged }) => {
              const id = row.offer.id;
              if (!("candidate" in row))
                return (
                  <li key={id}>
                    <Checkbox
                      label={row.name}
                      description={row.reason}
                      disabled
                    />
                  </li>
                );
              return (
                <li key={id} className="min-w-0 break-words">
                  <Checkbox
                    label={row.installed.manifest.name}
                    description={
                      <>
                        {row.installed.revision.slice(0, 12)} →{" "}
                        {row.candidate.revision.slice(0, 12)}
                        {newAccess && " · New or changed declared access"}
                        {originChanged &&
                          ` · Download origin: ${downloadHost(row)}`}
                      </>
                    }
                    checked={selected.includes(id)}
                    onCheckedChange={(checked) =>
                      setSelected((previous) =>
                        checked
                          ? [...previous, id]
                          : previous.filter((item) => item !== id),
                      )
                    }
                  />
                  <div className="mt-2 pl-8">
                    {newAccess ? (
                      <Access
                        row={row}
                        deviceEnv={deviceEnv}
                        onRetryDeviceEnv={onRetryDeviceEnv}
                      />
                    ) : (
                      <Accordion
                        items={[
                          {
                            value: id,
                            title: `${"url" in row.offer ? "Download" : "Source"} and access details`,
                            triggerLabel: `${"url" in row.offer ? "Download" : "Source"} and access details for ${row.installed.manifest.name}`,
                            content: (
                              <Access
                                row={row}
                                deviceEnv={deviceEnv}
                                onRetryDeviceEnv={onRetryDeviceEnv}
                              />
                            ),
                          },
                        ]}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {view.stage === "done" && (
        <ul
          className="m-0 flex list-none flex-col gap-4 p-0"
          aria-live="polite"
        >
          {view.results.map((item) => {
            const { row } = item;
            const activation = state.activation[row.offer.id];
            const currentActivation =
              activation?.revision === row.candidate.revision
                ? activation
                : undefined;
            const status =
              item.status === "updated"
                ? currentActivation?.status === "failed"
                  ? `Updated, but couldn't start. ${currentActivation.error ?? "See Manage plugins."}`
                  : currentActivation?.status === "starting"
                    ? "Updated. Starting…"
                    : "Updated."
                : `${item.status === "unconfirmed" ? "Update not confirmed" : "Not updated"}. ${item.reason}`;
            return (
              <li key={row.offer.id} className="break-words">
                <p className="m-0 text-label">{row.installed.manifest.name}</p>
                <p className="m-0 text-body-sm text-muted">{status}</p>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}
