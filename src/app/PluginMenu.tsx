import { useRef, useState } from "react";
import type { PluginInfo } from "../plugins/types";
import type { PluginManager } from "../plugins/manager";
import { DotsThreeIcon } from "../shared/design-system/icons";
import {
  MenuRoot,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuCheckboxItem,
} from "../shared/design-system/ui/Menu";
import { IconButton } from "../shared/design-system/ui/IconButton";
import { Button } from "../shared/design-system/ui/Button";
import { AlertDialog } from "../shared/design-system/ui/AlertDialog";
import { Dialog } from "../shared/design-system/ui/Dialog";
import { PluginAccessReview } from "./PluginAccessReview";
import { type StoreSession, submitPlugin } from "../plugins/community-store";

export function PluginMenu({
  plugin,
  plugins,
  busy,
  label = "More plugin actions",
  toggle,
  onRemoved,
  openUpdateSettings = false,
  store,
}: {
  plugin: PluginInfo;
  plugins: PluginManager;
  busy: boolean;
  label?: string;
  onRemoved?: () => void;
  toggle?: { label: string; disabled: boolean; run(): void };
  openUpdateSettings?: boolean;
  /** The current community, when its plugin store can take a submission. */
  store?: StoreSession | undefined;
}) {
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const rollBack = useRef<HTMLButtonElement>(null);
  const updateChoice = useRef<HTMLDivElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [showAccess, setShowAccess] = useState(false);
  const [submission, setSubmission] = useState<
    "confirm" | "sending" | "sent" | { error: string } | null
  >(null);
  // A plugin this person added from a folder: theirs to send.
  const submittable =
    !!store?.pluginStore &&
    !!plugin.updateSource &&
    "root" in plugin.updateSource;
  if (plugin.source !== "external") return null;
  return (
    <>
      <MenuRoot
        defaultOpen={openUpdateSettings}
        onOpenChangeComplete={(open) => {
          if (open && openUpdateSettings) updateChoice.current?.focus();
        }}
      >
        <MenuTrigger
          render={
            <IconButton
              ref={deleteTrigger}
              aria-label={label}
              size="sm"
              disabled={busy}
              icon={<DotsThreeIcon size={16} aria-hidden="true" />}
            />
          }
        />
        <MenuPopup
          align="end"
          aria-label="Plugin actions"
          finalFocus={
            confirmDelete || confirmRollback || showAccess || submission
              ? false
              : deleteTrigger
          }
        >
          <MenuItem onClick={() => setShowAccess(true)}>Review access</MenuItem>
          {plugin.manifest.updates &&
            plugin.updateSource &&
            "repository" in plugin.updateSource && (
              <MenuCheckboxItem
                ref={updateChoice}
                checked={
                  plugin.updateChecks ?? plugin.manifest.updates.defaultEnabled
                }
                disabled={busy}
                onCheckedChange={(checked) =>
                  void plugins.change(
                    checked ? "enable-update-checks" : "disable-update-checks",
                    plugin.manifest.id,
                  )
                }
              >
                Check for updates automatically
              </MenuCheckboxItem>
            )}
          {submittable && (
            <MenuItem disabled={busy} onClick={() => setSubmission("confirm")}>
              Submit to community store
            </MenuItem>
          )}
          {toggle && (
            <MenuItem disabled={toggle.disabled} onClick={toggle.run}>
              {toggle.label}
            </MenuItem>
          )}
          {plugin.source === "external" && plugin.previous && (
            <MenuItem
              disabled={busy || !!plugin.rollbackBlockedReason}
              onClick={() => {
                setRollbackError(null);
                setConfirmRollback(true);
              }}
            >
              Roll back
            </MenuItem>
          )}
          {plugin.source === "external" && (
            <MenuItem
              tone="danger"
              disabled={busy}
              onClick={() => {
                setDeleteError(null);
                setConfirmDelete(true);
              }}
            >
              Delete
            </MenuItem>
          )}
        </MenuPopup>
      </MenuRoot>
      <Dialog
        open={showAccess}
        onOpenChange={setShowAccess}
        title="What this plugin can do"
        finalFocus={deleteTrigger}
        actions={<Button onClick={() => setShowAccess(false)}>Done</Button>}
      >
        <PluginAccessReview manifest={plugin.manifest} />
      </Dialog>
      {submission && store && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && submission !== "sending") setSubmission(null);
          }}
          title={
            submission === "sent"
              ? "Sent for approval"
              : `Submit ${plugin.manifest.name} to the community store?`
          }
          finalFocus={deleteTrigger}
          actions={
            submission === "sent" ? (
              <Button onClick={() => setSubmission(null)}>Done</Button>
            ) : (
              <>
                <Button
                  disabled={submission === "sending"}
                  onClick={() => setSubmission(null)}
                >
                  Cancel
                </Button>
                <Button
                  variant="prominent"
                  disabled={submission === "sending"}
                  onClick={async () => {
                    setSubmission("sending");
                    try {
                      await submitPlugin(
                        store,
                        {
                          id: plugin.manifest.id,
                          revision: plugin.revision,
                        },
                        new AbortController().signal,
                      );
                      setSubmission("sent");
                    } catch (error) {
                      setSubmission({
                        error:
                          error instanceof Error && error.message
                            ? error.message
                            : "The plugin wasn’t sent. Try again.",
                      });
                    }
                  }}
                >
                  Submit
                </Button>
              </>
            )
          }
        >
          <p className="text-body-sm">
            {submission === "sent"
              ? "The community’s owner decides whether it joins the store. Until then it stays on your computer only."
              : "This sends the version you have installed now to the community’s owner. If they approve it, everyone in this community can install it from the store."}
          </p>
          {typeof submission === "object" && (
            <p role="alert" className="error text-body-sm">
              {submission.error}
            </p>
          )}
        </Dialog>
      )}
      {confirmRollback && (
        <AlertDialog
          title={`Roll back ${plugin.manifest.name}?`}
          description="Restore the previous installed version. You can update again from the source folder or repository."
          pending={busy || rollingBack}
          initialFocus={rollBack}
          finalFocus={deleteTrigger}
          onClose={() => setConfirmRollback(false)}
          actions={
            <>
              <Button
                disabled={busy || rollingBack}
                onClick={() => setConfirmRollback(false)}
              >
                Cancel
              </Button>
              <Button
                ref={rollBack}
                variant="prominent"
                disabled={
                  busy ||
                  rollingBack ||
                  !plugin.previous ||
                  !!plugin.rollbackBlockedReason
                }
                onClick={async () => {
                  if (
                    busy ||
                    rollingBack ||
                    !plugin.previous ||
                    plugin.rollbackBlockedReason
                  )
                    return;
                  setRollingBack(true);
                  setRollbackError(null);
                  try {
                    if (await plugins.change("rollback", plugin.manifest.id))
                      setConfirmRollback(false);
                    else
                      setRollbackError(
                        plugins.snapshot().error ??
                          "Plugin rollback wasn’t confirmed. Try again.",
                      );
                  } finally {
                    setRollingBack(false);
                  }
                }}
              >
                Roll back
              </Button>
            </>
          }
        >
          {rollbackError && (
            <p role="alert" className="error text-body-sm">
              {rollbackError}
            </p>
          )}
        </AlertDialog>
      )}
      {confirmDelete && (
        <AlertDialog
          title={`Delete ${plugin.manifest.name}?`}
          description="Removes this plugin and its rollback history from Buzz. You can install it again later."
          pending={busy || deleting}
          finalFocus={deleteTrigger}
          initialFocus={cancelDelete}
          onClose={() => setConfirmDelete(false)}
          actions={
            <>
              <Button
                ref={cancelDelete}
                disabled={busy || deleting}
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={busy || deleting}
                onClick={async () => {
                  if (busy || deleting) return;
                  setDeleting(true);
                  setDeleteError(null);
                  try {
                    if (await plugins.change("remove", plugin.manifest.id)) {
                      setConfirmDelete(false);
                      onRemoved?.();
                    } else
                      setDeleteError(
                        plugins.snapshot().error ??
                          "Plugin deletion wasn’t confirmed. Try again.",
                      );
                  } finally {
                    setDeleting(false);
                  }
                }}
              >
                Delete plugin
              </Button>
            </>
          }
        >
          {deleteError && (
            <p role="alert" className="error text-body-sm">
              {deleteError}
            </p>
          )}
        </AlertDialog>
      )}
    </>
  );
}
