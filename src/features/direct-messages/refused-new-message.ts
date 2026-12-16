import { tooOldToRetry } from "../messages/delivery";
import type { OutgoingEvent } from "../relay/outbox";

/** The recovery key of a new DM's first send, which New message owns. */
export const NEW_MESSAGE_RECOVERY = "direct-message:new";
/** A new DM's first send whose host read it back and refused it as too old
 * and not on the relay. It can never be confirmed or sent, so it holds
 * nothing and its owner may remove it. */
export const refusedNewMessage = (item: OutgoingEvent | undefined) =>
  item?.event.kind === 9 &&
  item.recovery?.key === NEW_MESSAGE_RECOVERY &&
  tooOldToRetry({
    delivery: item.delivery,
    deliveryError: item.error,
    createdAt: item.event.created_at,
  });
