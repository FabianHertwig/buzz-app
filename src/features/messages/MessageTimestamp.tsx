import type { ReactNode } from "react";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import {
  formatDayGroupLabel,
  formatFullTimestamp,
  formatCompactTime,
  formatItemTimestamp,
} from "../../shared/datetime";
import { useClockPreference } from "../../shared/clock-preference";
import { useLocalDay } from "../../shared/use-local-day";
import type { ChannelQueries } from "../relay/contracts";
import { useListedChannel } from "../relay/listed-channel";
import styles from "./Messages.module.css";

/** The divider above a day's first row: "Today", "Monday", "June 20, 2025".
 * `data-day` carries the local calendar day. */
export function DayDivider({ createdAt }: { createdAt: number }) {
  useLocalDay();
  const date = new Date(createdAt * 1000);
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
  return (
    <div className={styles.day}>
      <span className={styles.dayLabel}>
        <span data-day={day}>{formatDayGroupLabel(createdAt)}</span>
      </span>
    </div>
  );
}

/** The Message timestamps setting for a chat: shown, hidden everywhere, or
 * hidden in Solo chats. A hidden time stays available to assistive technology. */
export function useMessageTimeVisible(
  channels: Partial<Pick<ChannelQueries, "list" | "subscribeList">> | undefined,
  channelId: string | undefined,
) {
  const { messageTimestamps } = useClockPreference();
  const solo = useListedChannel(
    channels,
    channelId,
    (channel) => channel?.channelType === "solo",
  );
  return (
    messageTimestamps === "show" || (messageTimestamps === "hide-solo" && !solo)
  );
}

/** The byline includes a day outside today because its divider can scroll away.
 * When timestamps are hidden in settings, only assistive technology reads it. */
export function MessageTimestamp({
  createdAt,
  visible = true,
  compact = false,
}: {
  createdAt: number;
  visible?: boolean;
  compact?: boolean;
}) {
  useLocalDay();
  useClockPreference();
  const date = new Date(createdAt * 1000);
  const fullDate = formatFullTimestamp(createdAt);
  // Keep accessible dates out of copied conversation text.
  const accessible = <span className="sr-only select-none">{fullDate}</span>;
  if (!visible) return <time dateTime={date.toISOString()}>{accessible}</time>;
  return (
    <Tooltip content={fullDate} disableHoverablePopup>
      <time dateTime={date.toISOString()} style={{ cursor: "default" }}>
        <span aria-hidden="true">
          {compact
            ? formatCompactTime(createdAt)
            : formatItemTimestamp(createdAt, { withTime: true })}
        </span>
        {accessible}
      </time>
    </Tooltip>
  );
}

/** Grouped messages keep their date for assistive technology without an inline clock. */
export function MessageTimestampHint({
  createdAt,
  attachments = false,
  children,
}: {
  createdAt: number | undefined;
  /** Percentage-sized media needs the payload's full width. */
  attachments?: boolean;
  children: ReactNode;
}) {
  useLocalDay();
  useClockPreference();
  return (
    <div
      className={styles.messagePayload}
      data-message-payload=""
      data-attachments={attachments || undefined}
    >
      {children}
      {createdAt !== undefined && (
        <time
          dateTime={new Date(createdAt * 1000).toISOString()}
          className="sr-only select-none"
        >
          {formatFullTimestamp(createdAt)}
        </time>
      )}
    </div>
  );
}
