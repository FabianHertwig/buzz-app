import type { OutgoingEvent } from "./outbox";

export const MAX_PENDING = 256;
export const OUTBOX_FULL =
  "Too many outstanding operations. Open Unsent in the sidebar to free space.";
export const OUTBOX_STORAGE_FULL =
  "Outbox storage is full. Open Unsent in the sidebar to free space.";

export function outsidePublishWindow(createdAt: number) {
  return createdAt < Math.floor(Date.now() / 1000) - 15 * 60;
}

export function pendingReceipt(item: OutgoingEvent) {
  return (
    !!item.recovery ||
    (item.delivery !== "seen" &&
      !(item.event.kind === 9000 && item.acknowledged))
  );
}
