import type { OutgoingEvent } from "./outbox";
import { channelRowKind } from "./membership";

export const MAX_PENDING = 256;
export const OUTBOX_FULL =
  "Too many outstanding operations. Open Unsent in the sidebar to free space.";
export const OUTBOX_STORAGE_FULL =
  "Outbox storage is full. Open Unsent in the sidebar to free space.";

export function outsidePublishWindow(createdAt: number) {
  return createdAt < Math.floor(Date.now() / 1000) - 15 * 60;
}

// Keep typed content, edits and deletes charged. A reaction removal is
// itself a delete, identified by the target kind.
function background({ event }: OutgoingEvent) {
  return (
    !channelRowKind(event.kind) &&
    event.kind !== 40003 &&
    (event.kind !== 5 ||
      event.tags.some(([key, value]) => key === "k" && value === "7"))
  );
}

// A recovery owner must remain visible to older readers. These rows
// reserve primary slots even when the underlying command failed.
export function inactive(item: OutgoingEvent) {
  return (
    !item.recovery &&
    background(item) &&
    item.delivery !== "sending" &&
    (item.delivery === "failed" || outsidePublishWindow(item.event.created_at))
  );
}

export function pendingReceipt(item: OutgoingEvent) {
  return (
    !!item.recovery ||
    (item.delivery !== "seen" &&
      !(item.event.kind === 9000 && item.acknowledged))
  );
}
