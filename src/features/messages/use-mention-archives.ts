import { useEffect, useSyncExternalStore } from "react";
import type { ComposerSession } from "./composer-session";
import type { IdentityArchiveSnapshot } from "../relay/identity-archives";
const noop = () => () => {};
const unavailable: IdentityArchiveSnapshot = {
  status: "unavailable",
  archived: [],
};
const empty = () => unavailable;
/** Observe archive evidence; a demanding surface also reloads it after reconnect. */
export function useMentionArchives(
  session: ComposerSession,
  demand: boolean | "background" = false,
) {
  const snapshot = useSyncExternalStore(
    session.archives?.subscribe ?? noop,
    session.archives?.snapshot ?? empty,
    empty,
  );
  useEffect(() => {
    if (demand && snapshot.status !== "unavailable")
      void session.archives?.ensure({ background: demand === "background" });
  }, [session, demand, snapshot.status]);
  return snapshot;
}
/** The archived keys alone, for a surface that renders nothing else from the
 * snapshot: reads come and go without a render. With `demand`, a background
 * read starts whenever none has settled. */
export function useArchivedKeys(
  session: Pick<ComposerSession, "archives">,
  demand: boolean,
) {
  const archives = session.archives;
  const subscribe = archives?.subscribe ?? noop;
  const archived = useSyncExternalStore(
    subscribe,
    () => (archives?.snapshot() ?? unavailable).archived,
    () => unavailable.archived,
  );
  // `ensure` reads only from idle, so other statuses need no render.
  const idle = useSyncExternalStore(
    subscribe,
    () => archives?.snapshot().status === "idle",
    () => false,
  );
  useEffect(() => {
    if (demand && idle) void archives?.ensure({ background: true });
  }, [archives, demand, idle]);
  return archived;
}
