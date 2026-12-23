import type { ChannelMessage } from "../relay/contracts";
import { GROUP_CHANGED, GROUP_UNVERIFIED } from "../relay/group-mentions";
import { OLD_EVENT_NOT_FOUND } from "../relay/outbox";

export const DELIVERY_GRACE_MS = 10_000;
export function deliveryFeedback(
  row: Pick<
    ChannelMessage,
    "delivery" | "createdAt" | "deliveryError" | "deliveryNoticeOnError"
  >,
  now: number,
) {
  if (
    !row.delivery ||
    row.delivery === "seen" ||
    (row.deliveryNoticeOnError &&
      !row.deliveryError &&
      (row.delivery === "sending" || row.delivery === "accepted")) ||
    // Only an unconfirmed send waits; a failed one is already known.
    (row.delivery !== "failed" &&
      now < row.createdAt * 1000 + DELIVERY_GRACE_MS)
  )
    return undefined;
  if (tooOldToRetry(row)) return TOO_OLD_TO_RETRY;
  const group = groupRefusal(row);
  // An unknown delivery may have reached the relay: sending it again from
  // the composer could post it twice, so the sender checks first.
  if (group)
    return row.delivery === "failed"
      ? `Couldn’t send this message. ${group} Send it again from the composer and pick the group there.`
      : `Delivery not yet confirmed, and it can’t be retried: ${group.charAt(0).toLowerCase()}${group.slice(1)} Check the conversation before you send it again.`;
  if (row.delivery === "failed") return "Couldn’t send this message.";
  return row.deliveryError
    ? `Delivery not yet confirmed. ${row.deliveryError}`
    : "Delivery not yet confirmed.";
}

export const TOO_OLD_TO_RETRY =
  "This message is too old to retry. If it’s not in the conversation, send it again as a new message.";
/** This device refused to resend a message the relay would refuse as too
 * old and could not find, so every later Retry is refused the same way. The
 * relay's own timestamp refusal is left retryable: it also covers a message
 * signed by a clock running ahead, which the relay accepts later. */
export function tooOldToRetry(
  row: Pick<ChannelMessage, "delivery" | "deliveryError">,
) {
  if (row.delivery !== "failed" && row.delivery !== "unknown") return false;
  return row.deliveryError?.includes(OLD_EVENT_NOT_FOUND) ?? false;
}

/** The reason a group check refused this message, when every later Retry
 * is refused the same way: a group it mentions changed, or its saved group
 * mention can't be verified. A failed read of the groups is left retryable. */
export function groupRefusal(
  row: Pick<ChannelMessage, "delivery" | "deliveryError">,
) {
  if (row.delivery !== "failed" && row.delivery !== "unknown") return undefined;
  return [GROUP_CHANGED, GROUP_UNVERIFIED].find((reason) =>
    row.deliveryError?.includes(reason),
  );
}
