import type { RelaySnapshot } from "../relay/service";
import type { RelaySession } from "../relay/session";
import type { Navigation } from "./controller";
import {
  createLinkNotices,
  createMessageLinkRouting,
  type LinkCommunities,
} from "./message-link-community";
import type { NavigationScope } from "./targets";

type LinkAnswerFixture = "found" | "absent" | "error" | "hang";
export type LinkCommunityFixture = {
  list?: "loading" | "ready";
  channels?: string[];
  cachedList?: true;
  coverage?: "partial";
  /** How the session's roster read ended; still reading when unset. */
  roster?: "verified" | "error" | "deferred" | "pending";
  answer?: LinkAnswerFixture;
  held?: boolean;
  /** The held session can't be read: its socket is down, or the community
   * refused this account because its sign-in ended. */
  session?: "disconnected" | "signed-out";
  /** What looking up a channel the roster omits finds: a channel the
   * viewer can open, nothing, or a failed lookup. */
  lookup?: "public" | "none" | "fails" | "held";
  /** No badge has room to start this community's session. */
  noRoom?: true;
  name?: string;
};

/** Communities whose sessions answer exact reads as told, at the session
 * boundary. `reads` records every community a read reached. */
export function linkWorld(
  setup: Record<string, LinkCommunityFixture>,
  viewer = "a".repeat(64),
) {
  const reads: string[] = [];
  const held = new Set<() => void>();
  const lists = new Map<string, Set<() => void>>();
  const live = new Map<string, Set<() => void>>();
  const threads = new Map<string, Set<() => void>>();
  const lookups: string[] = [];
  const lookupSignals: AbortSignal[] = [];
  let finishLookup = (_failure?: Error) => {};
  const lookupHeld = new Promise<void>((resolve, reject) => {
    finishLookup = (failure) => (failure ? reject(failure) : resolve());
  });
  const session = (origin: string): RelaySession => {
    const community = () => setup[origin] ?? {};
    const opened = new Set<string>();
    return {
      ...(community().roster && {
        live: {
          snapshot: () => ({ roster: { state: community().roster } }),
          subscribe(listener: () => void) {
            const set = live.get(origin) ?? new Set();
            set.add(listener);
            live.set(origin, set);
            return () => set.delete(listener);
          },
        },
      }),
      channels: {
        ...(community().lookup && {
          async resolve(
            ids: readonly string[],
            options?: { signal?: AbortSignal },
          ) {
            lookups.push(origin);
            if (options?.signal) lookupSignals.push(options.signal);
            if (community().lookup === "fails")
              throw new Error("Lookup failed");
            if (community().lookup === "held") await lookupHeld;
            if (community().lookup !== "none")
              for (const id of ids) opened.add(id);
          },
          get: (id: string) =>
            opened.has(id) || community().channels?.includes(id)
              ? { id, ...(community().cachedList && { cached: true }) }
              : undefined,
        }),
        list: () => ({
          status: community().list ?? "ready",
          // A restored roster has no complete read behind it yet.
          ...(!community().cachedList &&
            !community().coverage && { rosterAsOf: 1 }),
          ...(community().coverage && { coverage: community().coverage }),
          channels: (community().channels ?? []).map((channel) => ({
            id: channel,
            ...(community().cachedList && { cached: true }),
          })),
        }),
        window: (channelId: string) => ({ channelId, rows: [] }),
        subscribeList(listener: () => void) {
          const set = lists.get(origin) ?? new Set();
          set.add(listener);
          lists.set(origin, set);
          return () => set.delete(listener);
        },
      },
      thread(channelId: string, messageId: string) {
        reads.push(origin);
        // The ready replacement service restores the directory before
        // confirming membership. The real session's exact read cannot use
        // a channel whose membership is still cached. A read answers anew
        // when the test says this community answered.
        const snapshot = () => {
          const answer = community().cachedList
            ? "absent"
            : (community().answer ?? "absent");
          return answer === "found"
            ? {
                status: "ready",
                target: { id: messageId, channelId },
                targetStatus: "ready",
                replies: [],
                canLoadMore: false,
              }
            : answer === "absent"
              ? {
                  status: "ready",
                  targetStatus: "unavailable",
                  replies: [],
                  canLoadMore: false,
                }
              : answer === "error"
                ? {
                    status: "error",
                    targetStatus: "error",
                    replies: [],
                    canLoadMore: true,
                    error: "Relay unavailable",
                  }
                : {
                    status: "loading",
                    targetStatus: "loading",
                    replies: [],
                    canLoadMore: true,
                  };
        };
        return {
          snapshot,
          subscribe(listener: () => void) {
            const set = threads.get(origin) ?? new Set();
            set.add(listener);
            threads.set(origin, set);
            return () => set.delete(listener);
          },
          refresh: async () => {},
          dispose() {},
        };
      },
    } as unknown as RelaySession;
  };
  const sessions = new Map(
    Object.keys(setup).map((origin) => [origin, session(origin)]),
  );
  const communities: LinkCommunities = {
    snapshot: () => ({
      viewer,
      memberships: Object.entries(setup).map(([origin, { name }]) => ({
        id: origin,
        name: name ?? new URL(origin).hostname,
      })),
    }),
    retained: ({ communityOrigin }: NavigationScope) =>
      setup[communityOrigin]?.held === false
        ? undefined
        : ({
            status:
              setup[communityOrigin]?.session === "disconnected"
                ? "disconnected"
                : setup[communityOrigin]?.session === "signed-out"
                  ? "error"
                  : "ready",
            generation: 1,
            session: sessions.get(communityOrigin),
            ...(setup[communityOrigin]?.session === "signed-out" && {
              denied: true,
              refusal: "sign-in",
            }),
          } as RelaySnapshot),
    subscribeHeld(listener) {
      held.add(listener);
      return () => held.delete(listener);
    },
    badgeRoom: (id) => !setup[id]?.noRoom,
  };
  return {
    communities,
    reads,
    lookups,
    lookupSignals,
    /** A held channel lookup answers, or fails with `failure`. */
    finishLookup: (failure?: Error) => finishLookup(failure),
    /** Listeners following each session's channel list. */
    following: (origin: string) => lists.get(origin)?.size ?? 0,
    rosterChanged(origin: string) {
      for (const listener of live.get(origin) ?? []) listener();
    },
    /** A community's reads in progress answer again, from its setup. */
    answered(origin: string) {
      for (const listener of [...(threads.get(origin) ?? [])]) listener();
    },
    /** A session's channel list changed. */
    listed(origin: string) {
      for (const listener of lists.get(origin) ?? []) listener();
    },
    /** A session started or stopped being held. */
    held() {
      for (const listener of held) listener();
    },
  };
}

/** The app's message link routing over `linkWorld`'s communities, opening
 * where `navigation` does, with its notices. */
export function linkRouting(
  setup: Record<string, LinkCommunityFixture>,
  navigation: Pick<Navigation, "open" | "snapshot" | "subscribe">,
  viewer?: string,
) {
  const world = linkWorld(setup, viewer);
  const notices = createLinkNotices();
  const links = createMessageLinkRouting(
    navigation,
    world.communities,
    notices,
    { waitMs: 1_000, readMs: 500 },
  );
  return { ...world, notices, links };
}
