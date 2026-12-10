import { useEffect, useMemo, useState } from "react";
import type { RelaySession } from "../../features/relay/session";
import { suggestChannels } from "./channel-suggestions";

/** Public channels that fit the owner's saved goal, from the same read-only
 * directory the channel browser uses. Joining stays with the channel's own
 * preview. */
export function useChannelSuggestions(
  session: RelaySession,
  goal: string | undefined,
  enabled: boolean,
) {
  const channels = session.channels;
  const [directory, setDirectory] = useState(
    () => channels.browseDirectory?.() ?? [],
  );
  useEffect(() => {
    if (!enabled || !goal) return;
    const update = () => setDirectory(channels.browseDirectory?.() ?? []);
    update();
    const controller = new AbortController();
    void channels
      .readDirectory?.({ signal: controller.signal })
      ?.catch(() => {});
    const stop = channels.subscribeDirectory?.(update);
    return () => {
      controller.abort();
      stop?.();
    };
  }, [channels, goal, enabled]);
  return useMemo(() => {
    if (!enabled) return [];
    const joined = new Set(
      channels
        .list()
        .channels.filter((channel) => !channel.readOnly)
        .map((channel) => channel.id),
    );
    return suggestChannels(goal, directory, joined);
  }, [channels, goal, directory, enabled]);
}
