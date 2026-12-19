import type { EventData } from "../../features/relay/events";
import type { RelayData } from "../../features/relay/service";
import { communityFromScope } from "../../features/relay/gifs";
import {
  MEMBERSHIP_KIND,
  membersFromSnapshot,
  type Member,
  type Role,
} from "./api";

export type MembershipSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  members: readonly Member[] | null;
  role?: Role;
  refreshing: boolean;
  error?: string;
}>;

const initial: MembershipSnapshot = Object.freeze({
  status: "idle",
  members: null,
  refreshing: false,
});
const newestFirst = (a: EventData, b: EventData) =>
  b.created_at - a.created_at || a.id.localeCompare(b.id);
const UNCONFIRMED =
  "Could not load members: the relay did not return the current list";
const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** One verified community roster owner shared by Settings navigation and content. */
export function createCommunityMembership(relay: RelayData) {
  let value = initial;
  let key = "";
  let latestRoster: EventData | undefined;
  let controller: AbortController | undefined;
  let explicitRefresh = false;
  // An accepted change no roster has shown yet, kept for its community until
  // the writer or a live roster reflects it.
  let expected:
    | { scope: string; reflects: (members: readonly Member[]) => boolean }
    | undefined;
  // A live (not replayed) roster arrived during the current confirmation.
  let liveConfirmed = false;
  let disposed = false;
  let demands = 0;
  let stopLive: (() => void) | undefined;
  let cancellationRetried = "";
  const listeners = new Set<() => void>();
  const publish = (next: MembershipSnapshot) => {
    value = Object.freeze(next);
    for (const listener of listeners) listener();
  };
  const current = () => {
    const connection = relay.snapshot();
    const nextKey = `${connection.generation}:${connection.status === "ready" ? (connection.scope ?? "") : ""}`;
    if (nextKey !== key) {
      key = nextKey;
      controller?.abort();
      stopLive?.();
      stopLive = undefined;
      value = initial;
      latestRoster = undefined;
      if (connection.status === "ready" && expected?.scope !== connection.scope)
        expected = undefined;
    }
    return connection;
  };
  /** Settles the expected change against `members`; true once nothing is outstanding. */
  const settled = (members: readonly Member[] | null) => {
    if (expected && members && expected.reflects(members)) expected = undefined;
    return !expected;
  };
  const publishRoster = (
    event: EventData | undefined,
    author: string,
    viewer: string,
    refreshing = false,
    error?: string,
  ) => {
    const members = event ? membersFromSnapshot(event, author) : null;
    if (event) latestRoster = event;
    const role = members?.find((member) => member.pubkey === viewer)?.role;
    publish({
      status: "ready",
      members,
      ...(role ? { role } : {}),
      refreshing,
      ...(error ? { error } : {}),
    });
  };
  const load = async (refresh: boolean, reacquired = false, retry = false) => {
    const connection = current();
    if (
      disposed ||
      connection.status !== "ready" ||
      !connection.scope ||
      !connection.viewer
    )
      return;
    const viewer = connection.viewer;
    // An outstanding change is confirmed by the writer, whoever asks to load.
    const fresh = refresh || !!expected;
    if (demands && !stopLive) {
      const session = connection.session;
      const subscribedKey = key;
      stopLive = session.subscribeLive(
        ({ events, replay }) => {
          if (disposed || !demands || subscribedKey !== key) return;
          const author = session.relayAuthor;
          if (!author) return;
          const latest = events
            .filter(
              (event) =>
                event.kind === MEMBERSHIP_KIND && event.pubkey === author,
            )
            .sort(newestFirst)[0];
          if (
            !latest ||
            (latestRoster && newestFirst(latest, latestRoster) >= 0)
          )
            return;
          // Replayed history shows a newer roster but confirms no write.
          if (!replay) liveConfirmed = true;
          const confirmed =
            !replay && settled(membersFromSnapshot(latest, author));
          publishRoster(
            latest,
            author,
            viewer,
            explicitRefresh && value.refreshing,
            confirmed ? undefined : value.error,
          );
        },
        { replay: true },
      );
    }
    if (
      !fresh &&
      !retry &&
      (value.status === "loading" || (value.status === "ready" && !reacquired))
    )
      return;
    controller?.abort();
    const owner = new AbortController();
    controller = owner;
    explicitRefresh = fresh;
    liveConfirmed = false;
    const capturedKey = key;
    const retained = value.status === "ready" ? value.members : null;
    publish({
      status: retained ? "ready" : "loading",
      members: retained,
      ...(value.role ? { role: value.role } : {}),
      refreshing: true,
    });
    try {
      const community = communityFromScope(connection.scope);
      if (!community) throw new Error("Choose a connected community");
      const author = connection.session.relayAuthor;
      if (!author) throw new Error("Community authority unavailable");
      const filter = {
        kinds: [MEMBERSHIP_KIND],
        authors: [author],
        limit: 1,
      };
      const settings = { fresh: true, signal: owner.signal };
      // Confirming a change reads only the writer's answer: a replica can
      // still serve the roster from before it, and live history merged into
      // a page confirms nothing.
      const events = fresh
        ? await connection.session.readRemote(
            [{ ...filter, consistency: "strong" }],
            settings,
          )
        : await connection.session.read([filter], settings);
      if (owner.signal.aborted || capturedKey !== key) return;
      const latest = [...events].sort(newestFirst)[0];
      if (latestRoster && (!latest || newestFirst(latest, latestRoster) > 0)) {
        // A confirmation that saw no roster at least as new holds the change.
        const unconfirmed =
          fresh && (!liveConfirmed || !settled(value.members));
        publish({
          ...value,
          refreshing: false,
          ...(unconfirmed ? { error: UNCONFIRMED } : {}),
        });
        return;
      }
      const members = latest ? membersFromSnapshot(latest, author) : null;
      publishRoster(
        latest,
        author,
        viewer,
        false,
        fresh && !settled(members) ? UNCONFIRMED : undefined,
      );
    } catch (reason) {
      if (owner.signal.aborted || capturedKey !== key || disposed) return;
      if (
        reason instanceof DOMException &&
        reason.name === "AbortError" &&
        cancellationRetried !== capturedKey
      ) {
        cancellationRetried = capturedKey;
        // Retry the cancelled read as it was: only a refresh confirms a change.
        return load(fresh, reacquired, true);
      }
      publish({
        status: value.members ? "ready" : "error",
        members: value.members,
        ...(value.role ? { role: value.role } : {}),
        refreshing: false,
        error: `Could not load members: ${message(reason)}`,
      });
    }
  };
  const relayChanged = () => {
    const before = key;
    const connection = current();
    for (const listener of listeners) listener();
    if (before !== key && demands && connection.status === "ready")
      void load(false);
  };
  const stop = relay.subscribe(relayChanged);
  return {
    snapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensure() {
      const reacquired = demands === 0;
      demands++;
      void load(false, reacquired);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        demands--;
        if (!demands) {
          stopLive?.();
          stopLive = undefined;
        }
      };
    },
    /** Reads the writer; with `reflects`, until a roster shows that accepted change. */
    refresh(reflects?: (members: readonly Member[]) => boolean) {
      const scope = current().scope;
      if (reflects && scope) expected = { scope, reflects };
      return load(true);
    },
    dispose() {
      disposed = true;
      stop();
      stopLive?.();
      controller?.abort();
      listeners.clear();
    },
  };
}

export type CommunityMembership = ReturnType<typeof createCommunityMembership>;
export const canManageMembership = (snapshot: MembershipSnapshot) =>
  snapshot.status === "ready" &&
  (snapshot.role === "owner" || snapshot.role === "admin");
