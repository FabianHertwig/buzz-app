import { Button } from "../../shared/design-system/ui/Button";
import { isWorkflowOperation } from "../workflows/protocol";
import { useState, useSyncExternalStore } from "react";
import { PRODUCT_FEEDBACK_KIND } from "../relay/product-feedback";
import {
  HELD_RETRY_REFUSED,
  type Outbox,
  type OutgoingEvent,
} from "../relay/outbox";
import type { RelaySession } from "../relay/session";
import { isBatchAddition } from "../channel-members/members";
import { soloAdminSetup } from "../relay/solo-admins";
import { migrationSource } from "../relay/migration";
import { refusedPinCommand, type PinSource } from "../relay/pins";
import { RefusedPin } from "./RefusedPin";

import { Dialog } from "../../shared/design-system/ui/Dialog";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { formatPublicKey } from "../../shared/identity/public-key";
import { attemptEnded } from "../relay/withdraw";

export type OutboxActions = {
  outbox: Outbox;
  memberAdditions: Pick<RelaySession["memberAdditions"], "add">;
  pins?: PinSource | undefined;
};

/** A batch names everyone its Retry re-adds. */
function additionLabel(tags: readonly (readonly string[])[]) {
  const people = tags.filter(([tag]) => tag === "p");
  return people.length > 1
    ? `Add ${people.length} people`
    : `Add member ${formatPublicKey(people[0]?.[1] ?? "") ?? ""}`;
}

function requiresSharingReview(item: OutgoingEvent) {
  return (
    item.event.kind === 9000 &&
    !item.recovery?.key.startsWith("member-add:") &&
    item.event.tags.some(([tag]) => tag === "role")
  );
}

function retryable(item: OutgoingEvent) {
  return (
    item.event.kind !== PRODUCT_FEEDBACK_KIND &&
    !isWorkflowOperation(item.event) &&
    !requiresSharingReview(item) &&
    !item.guarded &&
    !item.held &&
    !refusedPinCommand(item) &&
    (item.delivery === "failed" ||
      item.delivery === "unknown" ||
      // A kept batch still names someone unsettled.
      (isBatchAddition(item) && item.delivery !== "sending"))
  );
}

function removable(item: OutgoingEvent) {
  return (
    item.delivery !== "sending" &&
    (!soloAdminSetup(item) || item.delivery === "failed")
  );
}

async function retry(
  item: OutgoingEvent,
  { outbox, memberAdditions }: OutboxActions,
) {
  if (item.event.kind === 9000) {
    if (requiresSharingReview(item))
      throw new Error("Check access in Members or Doc sharing.");
    const channelId = item.event.tags.find(([tag]) => tag === "h")?.[1];
    const pubkeys = item.event.tags.flatMap(([tag, value]) =>
      tag === "p" && value ? [value] : [],
    );
    if (!channelId || !pubkeys.length)
      throw new Error("Reopen Members to check this addition.");
    // A stale explicit role must never overwrite a newer
    // admission, so each person is checked again. A guest
    // addition is retried as one, so it never sends a
    // writing role. A single addition finishes only its own
    // receipt. Retry a batch through Add for each person
    // so the session rechecks the roster before writing.
    const guest = item.event.tags.some(
      ([tag, value]) => tag === "role" && value === "guest",
    );
    const batch = isBatchAddition(item);
    const migration = migrationSource(item.event.tags);
    const results = await Promise.allSettled(
      pubkeys.map((pubkey) =>
        memberAdditions.add(channelId, pubkey, {
          ...(guest ? { role: "guest" as const } : {}),
          ...(batch ? {} : { retry: true as const }),
          ...(migration === undefined ? {} : { migration }),
          ...(batch && migration !== undefined
            ? { batchReceipt: item.event.id }
            : {}),
        }),
      ),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  } else outbox.retry(item.event.id);
}

async function discard(item: OutgoingEvent, outbox: Outbox) {
  const shareReceipt =
    item.event.kind === 9 &&
    // Share receipts, including those of earlier flows.
    /^(snapshot-share:(agent|team)|solo-share-link:[^:]+|agent-share:[^:]+):.+$/.test(
      item.recovery?.key ?? "",
    ) &&
    (item.delivery === "accepted" || item.delivery === "seen");
  if (shareReceipt) await outbox.acknowledge(item.event.id);
  await outbox.dismiss(item.event.id);
}

function label(item: OutgoingEvent) {
  const { kind, content, tags } = item.event;
  if (soloAdminSetup(item)) return "Opening agent admin setup";
  if (kind === 9000) return additionLabel(tags);
  if (kind === PRODUCT_FEEDBACK_KIND) return "Private feedback";
  if (kind === 7) return `Reaction ${content.slice(0, 32)}`;
  if (kind === 5)
    return tags.some(([k, v]) => k === "k" && v === "7")
      ? "Remove reaction"
      : "Delete";
  if (kind === 40100) return "Canvas save";
  if (kind === 30078) return "Recipe save";
  if (kind === 9) return content.slice(0, 100) || "Message";
  if (kind === 40003) return `Edit · ${content.slice(0, 100)}`;
  return `Operation ${kind}`;
}

export function Unsent({
  session,
  outbox,
  link = false,
}: {
  session: RelaySession;
  outbox: Outbox;
  link?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const operations = useSyncExternalStore(
    outbox.subscribe,
    outbox.snapshot,
    outbox.snapshot,
  );
  const count = operations.filter(
    (item) =>
      item.delivery === "failed" ||
      item.delivery === "unknown" ||
      (item.delivery === "accepted" && item.unconfirmed),
  ).length;
  if (!open && !link && !count) return null;
  return (
    <>
      <Button
        type="button"
        variant={link ? "link" : "subtle"}
        size="sm"
        onClick={() => setOpen(true)}
      >
        Unsent ({count})
      </Button>
      {open && (
        <Dialog
          open
          onOpenChange={setOpen}
          title="Unsent"
          description="Items on this device may already have arrived. Discard removes the local copy only."
        >
          {operations.length ? (
            <OutboxItems
              outbox={outbox}
              memberAdditions={session.memberAdditions}
              pins={session}
              channelName={(id) => session.channels.get?.(id)?.name}
              operations={operations}
            />
          ) : (
            <p>No unsent items.</p>
          )}
        </Dialog>
      )}
    </>
  );
}

export function OutboxItems({
  operations,
  removeLabel,
  channelName,
  ...actions
}: OutboxActions & {
  operations: readonly OutgoingEvent[];
  removeLabel?: string;
  channelName?: (id: string) => string | undefined;
}) {
  const { outbox, pins } = actions;
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<readonly OutgoingEvent[]>();
  const retryItems = operations.filter(
    (item) => item.event.kind === 9 && !item.recovery && retryable(item),
  );
  const discardItems = operations.filter(removable);
  async function run(
    items: readonly OutgoingEvent[],
    action: "retry" | "discard",
  ) {
    setBusy(true);
    setError(undefined);
    setConfirm(undefined);
    let failure: string | undefined;
    for (const item of items) {
      // A live echo, replacement or another action can settle the row while
      // confirmation is open or while an earlier action is in flight.
      if (!removeLabel && !outbox.snapshot().includes(item)) continue;
      try {
        if (action === "discard") await discard(item, outbox);
        else {
          await retry(item, actions);
          if (items.length > 1) await attemptEnded(outbox, item.event.id);
        }
      } catch (reason) {
        failure ??= String(reason);
      }
    }
    setError(failure);
    setBusy(false);
  }
  return (
    <>
      {!removeLabel && (
        <div className="flex gap-2">
          <Button
            disabled={busy || !retryItems.length}
            onClick={() => void run(retryItems, "retry")}
          >
            Retry all messages
          </Button>
          <Button
            disabled={busy || !discardItems.length}
            onClick={() => setConfirm(discardItems)}
          >
            Discard all
          </Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <ul
        className="flex flex-col gap-2 overflow-auto"
        style={removeLabel ? { maxHeight: "10rem" } : undefined}
      >
        {operations.map((item) => {
          const channel = item.event.tags.find(([tag]) => tag === "h")?.[1];
          return (
            <li key={item.event.id} className="wrap-anywhere">
              <span>
                {label(item)} ·{" "}
                {
                  {
                    sending: "Sending",
                    accepted: "Accepted",
                    unknown: "Unconfirmed",
                    failed: "Not sent",
                    seen: "Sent",
                  }[item.delivery]
                }
              </span>{" "}
              {!removeLabel && channel && (
                <span className="text-caption">
                  {channelName?.(channel) || channel}{" "}
                </span>
              )}
              {retryable(item) && (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() => void run([item], "retry")}
                >
                  Retry
                </Button>
              )}{" "}
              {requiresSharingReview(item) && (
                <span>
                  Check access in Members or Doc sharing before trying again.
                </span>
              )}
              {!requiresSharingReview(item) &&
                item.guarded &&
                (item.delivery === "failed" || item.delivery === "unknown") && (
                  <span>
                    Retry from the channel or agent profile after checking
                    membership.
                  </span>
                )}{" "}
              {item.held &&
                (item.delivery === "failed" || item.delivery === "unknown") && (
                  <span>{HELD_RETRY_REFUSED}</span>
                )}{" "}
              {refusedPinCommand(item) && (
                <RefusedPin source={pins} item={item} />
              )}{" "}
              {removable(item) && (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    removeLabel
                      ? void run([item], "discard")
                      : setConfirm([item])
                  }
                >
                  {removeLabel ?? "Discard"}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {confirm && (
        <AlertDialog
          title={`Discard ${confirm.length} ${confirm.length === 1 ? "item" : "items"}?`}
          description="Unsent text will be lost. Sent messages stay in the conversation. Items that require confirmation elsewhere will stay here."
          onClose={() => setConfirm(undefined)}
          actions={
            <>
              <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
              <Button
                variant="destructive"
                onClick={() => void run(confirm, "discard")}
              >
                Discard
              </Button>
            </>
          }
        />
      )}
    </>
  );
}
