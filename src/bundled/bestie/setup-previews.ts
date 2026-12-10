import { useSyncExternalStore } from "react";
import { viewerMember } from "../../features/relay/membership";
import type { RelaySession } from "../../features/relay/session";

const previewed = new Map<string, Map<string, string>>();
const key = (scope: string, agent: string) => JSON.stringify([scope, agent]);

/** The channels the owner opened from the setup strip, kept in memory while
 * Buzz runs. A restart forgets them, and then no join is reported. */
export function rememberPreview(
  scope: string,
  agent: string,
  channel: { id: string; name: string },
) {
  const id = key(scope, agent);
  previewed.set(
    id,
    (previewed.get(id) ?? new Map()).set(channel.id, channel.name),
  );
}

export function forgetPreviews(scope: string, agent: string) {
  previewed.delete(key(scope, agent));
}

/** The previewed channel the owner has since joined, once the relay confirms
 * their membership of it: only then does a join count as done. */
export function useJoinedPreview(
  session: RelaySession,
  scope: string,
  agent: string,
) {
  const joined = useSyncExternalStore(session.channels.subscribeList, () => {
    const names = previewed.get(key(scope, agent));
    if (!names?.size) return undefined;
    return session.channels
      .list()
      .channels.find(
        (channel) =>
          names.has(channel.id) &&
          !channel.readOnly &&
          !channel.cached &&
          !channel.pending &&
          viewerMember(channel, session.viewer),
      )?.id;
  });
  const name = joined
    ? previewed.get(key(scope, agent))?.get(joined)
    : undefined;
  return joined && name ? { id: joined, name } : undefined;
}
