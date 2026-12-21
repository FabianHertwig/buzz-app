import type { ChannelSummary } from "../../features/relay/contracts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The clock shows only when cleanup is this close, whatever the lifetime. */
export const ARCHIVE_WARNING_MS = 3 * DAY_MS;

/**
 * When the relay will archive a temporary channel, in ms: an estimate. It is
 * the lifetime after the last activity (or creation), but not before the
 * deadline the relay last signed, which it resets when the lifetime changes or
 * the channel is unarchived. The relay restarts the lifetime on activity the
 * client doesn't count, such as agents-only messages, and from its own clock
 * rather than the sender's, so the real deadline can differ either way.
 * Unknown until activity has been read, so a loading list never shows every
 * old channel as about to archive, and for an archived channel.
 */
export function archiveDeadline(channel: ChannelSummary): number | undefined {
  if (
    channel.ttlSeconds === undefined ||
    channel.archived ||
    !channel.activityKnown
  )
    return undefined;
  const since = channel.lastActivityAt ?? channel.createdAt;
  const fromActivity =
    since === undefined ? undefined : (since + channel.ttlSeconds) * 1000;
  const signed =
    channel.ttlDeadline === undefined ? undefined : channel.ttlDeadline * 1000;
  if (fromActivity === undefined) return signed;
  return signed === undefined ? fromActivity : Math.max(fromActivity, signed);
}

/** The clock's hint and accessible name, or undefined while it stays hidden.
 * The sidebar hides it until `warning` remains; the header always shows it. */
export function archiveCountdownLabel(
  deadline: number,
  now: number,
  warning = ARCHIVE_WARNING_MS,
): string | undefined {
  const remaining = deadline - now;
  if (remaining > warning) return undefined;
  if (remaining <= 0) return "Archives soon";
  return `Archives in ${remainingLabel(remaining)}`;
}

/** When `archiveCountdownLabel` next changes, in ms; Infinity when it won't. */
export function archiveCountdownChangesAt(
  deadline: number,
  now: number,
  warning = ARCHIVE_WARNING_MS,
) {
  const remaining = deadline - now;
  if (remaining > warning) return deadline - warning;
  if (remaining <= 0) return Number.POSITIVE_INFINITY;
  // The label rounds down to its one unit; it changes once remaining drops
  // below the current multiple.
  const step =
    remaining >= DAY_MS ? DAY_MS : remaining >= HOUR_MS ? HOUR_MS : MINUTE_MS;
  return deadline - Math.floor(remaining / step) * step + 1;
}

/** The largest whole unit of days, hours or minutes, rounded down so it never
 * promises more time than is left. */
function remainingLabel(remaining: number) {
  if (remaining >= DAY_MS) return unit(remaining, DAY_MS, "day");
  if (remaining >= HOUR_MS) return unit(remaining, HOUR_MS, "hour");
  if (remaining >= MINUTE_MS) return unit(remaining, MINUTE_MS, "minute");
  return "less than a minute";
}

function unit(remaining: number, size: number, name: string) {
  const count = Math.floor(remaining / size);
  return `${count} ${name}${count === 1 ? "" : "s"}`;
}
