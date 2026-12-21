import { useLayoutEffect } from "react";
import { channelTiming } from "./ui";

export function hasVisibleChannelRows(channel: string) {
  const timeline = document.querySelector(
    `[data-channel-timeline="${CSS.escape(channel)}"]:not([inert])`,
  );
  if (!timeline) return false;
  const viewport = timeline.getBoundingClientRect();
  return [...timeline.querySelectorAll("[data-message-id]")].some((row) => {
    const rect = row.getBoundingClientRect();
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > viewport.top &&
      rect.top < viewport.bottom
    );
  });
}

/** A virtualizer can mount rows after its parent's layout effects have run.
 * This witness mounts alongside rows while an input timing is pending. */
export function TelemetryVisibleRows({
  owner,
  channel,
}: {
  owner: object;
  channel: string;
}) {
  useLayoutEffect(() => {
    channelTiming.visible(
      owner,
      channel,
      () => hasVisibleChannelRows(channel),
      "ok",
    );
  }, [owner, channel]);
  return null;
}
