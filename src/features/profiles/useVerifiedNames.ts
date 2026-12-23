import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { PROFILE_CACHE_BASE } from "../relay/budget";
import type { ProfileQueries } from "../relay/profile-directory";
import {
  type NamePreference,
  namePreference,
  verifiedLabel,
} from "./name-preference";
import type { RelaySession } from "../relay/session";
import type {
  VerifiedProfile,
  VerifiedProfileAuthority,
} from "../relay/verified-profile";

/** The session parts a people search needs to name its rows. A session that
 * cannot read verified names (a composer bridge) still gets shared ones. */
export type VerifiedNamesSession = {
  profiles: ProfileQueries;
  directMessages: Partial<
    Pick<RelaySession["directMessages"], "verified" | "searched">
  >;
};
type Found = Map<string, { profile: VerifiedProfile | undefined; at: number }>;

/** Subjects per read: one people page. */
const BATCH = 30;
/** How long a lookup answers before it is asked again, as the shared
 * directory refreshes discovery. */
const FRESH_MS = 5 * 60_000;
const none: ReadonlyMap<string, VerifiedProfile> = new Map();
// People looked up per session and authority, so a picker that remounts on
// each keystroke does not ask again. Bounded like the shared profile cache and
// re-asked after FRESH_MS; another authority, or the same key re-enabled,
// starts over.
const lookups = new WeakMap<
  ProfileQueries,
  { authority: VerifiedProfileAuthority; found: Found; stop: () => void }
>();
function foundFor(
  profiles: ProfileQueries,
  authority: VerifiedProfileAuthority,
) {
  const current = lookups.get(profiles);
  if (current?.authority === authority) return current.found;
  current?.stop();
  const found: Found = new Map();
  // A shared head supersedes a search's answer for good, mounted or not, so
  // the answer cannot return once the shared cache evicts that head.
  let seen = profiles.verifiedRevision?.() ?? 0;
  const stop = profiles.subscribe(() => {
    const since = seen;
    seen = profiles.verifiedRevision?.() ?? 0;
    if (seen === since) return;
    for (const pubkey of found.keys())
      if (superseded(profiles, pubkey, since)) found.delete(pubkey);
  });
  lookups.set(profiles, { authority, found, stop });
  return found;
}
type Signed = { signedAt?: number | undefined; headId?: string | undefined };
/** How two reads of a person's head compare when both found one, however
 * late either arrived: later signed wins, and a tie goes to the lower id, as
 * the relay orders them. */
function signedOrder(a: Signed | undefined, b: Signed | undefined) {
  if (a?.signedAt === undefined || b?.signedAt === undefined) return undefined;
  if (a.signedAt !== b.signedAt) return Math.sign(a.signedAt - b.signedAt);
  if (!a.headId || !b.headId || a.headId === b.headId) return 0;
  return a.headId < b.headId ? 1 : -1;
}
/** Whether a shared head outranks a search's answer from `revision`: one is
 * held now, or a later one arrived, even if the shared cache evicted it. */
function superseded(
  profiles: ProfileQueries,
  pubkey: string,
  revision: number,
) {
  return (
    !!profiles.verifiedHeld?.(pubkey) ||
    !!profiles.verifiedSince?.(pubkey, revision)
  );
}

/**
 * Community-verified names for people a search found that the shared profiles
 * have not verified. While `settled`, the unasked ones are read in the
 * background, a page at a time. One pass asks at most as many as the cache
 * holds (PROFILE_CACHE_BASE); the rest of a longer list keep their profile
 * names until a later pass. A changed `key` (the typed query) or list cancels
 * the read, and an unsettled list starts none. Names belong to the authority
 * that checked them: when the community withdraws or changes it, none are
 * returned until they are checked again.
 */
export function useVerifiedNames(
  ...lookup: Parameters<typeof useVerifiedLookup>
): ReadonlyMap<string, VerifiedProfile> {
  return useVerifiedLookup(...lookup).names;
}
/**
 * `useVerifiedNames`, and whether this lookup may still name some of `people`
 * for the first time: an expired answer still names its person while it is read
 * again. A read that fails ends only its own lookup: the next one waits again.
 */
export function useVerifiedLookup(
  session: VerifiedNamesSession,
  people: readonly { pubkey: string; isAgent?: boolean | undefined }[],
  {
    key = "",
    settled = true,
    priority,
  }: {
    key?: string;
    settled?: boolean;
    /** "foreground" when rows wait for the names. */
    priority?: "foreground" | "background";
  } = {},
): { names: ReadonlyMap<string, VerifiedProfile>; pending: boolean } {
  const { profiles } = session;
  const read = session.directMessages?.verified;
  const searched = session.directMessages?.searched;
  const authority = useSyncExternalStore(profiles.subscribe, () =>
    profiles.verifiedAuthority?.(),
  );
  // A shared head that arrives later outranks a search's answer, even one that
  // leaves the shared profiles as they were.
  const heads = useSyncExternalStore(
    profiles.subscribe,
    () => profiles.verifiedRevision?.() ?? 0,
  );
  // A lookup that lands here or in another reader (a pending mention) names
  // the rows, so names and `namesPending` read the same answers.
  const landed = useSyncExternalStore(subscribeLookups, () => lookupVersion);
  const subjects = people
    .flatMap(({ pubkey, isAgent }) => (isAgent ? [] : [pubkey]))
    .join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: each change starts another lookup.
  const lookup = useMemo(
    () => ({ ended: false }),
    [profiles, read, searched, authority, subjects, settled, key],
  );
  const [, setEnded] = useState<typeof lookup>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed key cancels the read.
  useEffect(() => {
    if (!settled || !authority || !read || !subjects) return;
    const found = foundFor(profiles, authority);
    const known = profiles.snapshot();
    const now = Date.now();
    // One pass asks each unasked person once, in pages, at most as many as the
    // cache holds; eviction during the pass cannot ask anyone again. A search
    // that answered for someone since their lookup outdates it.
    const queue = subjects
      .split(",")
      .filter(
        (pubkey) =>
          (now - (found.get(pubkey)?.at ?? -Infinity) >= FRESH_MS ||
            !!searched?.(pubkey, authority)) &&
          !known.get(pubkey)?.verified &&
          !profiles.verifiedHeld?.(pubkey),
      )
      .slice(0, PROFILE_CACHE_BASE);
    if (!queue.length) {
      lookup.ended = true;
      return;
    }
    const controller = new AbortController();
    void (async () => {
      for (let start = 0; start < queue.length; start += BATCH) {
        const wanted = queue.slice(start, start + BATCH);
        const asked = profiles.verifiedRevision?.() ?? 0;
        const result = await read(wanted, controller.signal, priority).catch(
          // A failed read checked nothing, like a changed authority: the pass
          // ends, and the rows keep their profile names until asked again.
          () => undefined,
        );
        // Nothing was checked, or not by this authority: ask again later.
        if (controller.signal.aborted || result?.authority !== authority)
          return;
        rememberVerified(profiles, result, wanted, asked);
      }
    })().finally(() => {
      if (controller.signal.aborted) return;
      lookup.ended = true;
      setEnded(lookup);
    });
    return () => controller.abort();
  }, [lookup]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a landed read moves the revision.
  const names = useMemo(() => {
    const current = authority && lookups.get(profiles);
    if (!current || current.authority !== authority || !subjects) return none;
    const named = new Map<string, VerifiedProfile>();
    for (const pubkey of subjects.split(",")) {
      const profile = current.found.get(pubkey)?.profile;
      if (profile && !profiles.verifiedHeld?.(pubkey))
        named.set(pubkey, profile);
    }
    return named.size ? named : none;
  }, [profiles, authority, subjects, landed, heads]);
  return {
    names,
    pending: !lookup.ended && namesPending(session, people, Infinity),
  };
}

let lookupVersion = 0;
const lookupListeners = new Set<() => void>();
/** Re-renders when any name `searchedNames` reads may have changed: the
 * authority, a shared head or a lookup. */
export function useNamesRevision(profiles: ProfileQueries) {
  const authority = useSyncExternalStore(profiles.subscribe, () =>
    profiles.verifiedAuthority?.(),
  );
  const heads = useSyncExternalStore(
    profiles.subscribe,
    () => profiles.verifiedRevision?.() ?? 0,
  );
  const landed = useSyncExternalStore(subscribeLookups, () => lookupVersion);
  return useMemo(() => [authority, heads, landed], [authority, heads, landed]);
}
/** Notifies when a lookup lands, for lists filtered by `searchedNames`. */
export function subscribeLookups(listener: () => void) {
  lookupListeners.add(listener);
  return () => void lookupListeners.delete(listener);
}

/**
 * Keeps a read's answers for `wanted`, asked at shared `revision`, where these
 * lookups and `verifiedName` find them, so a search read elsewhere (a pending
 * mention) names the chooser's rows too. A shared head that arrived during
 * the read answers instead.
 */
export function rememberVerified(
  profiles: ProfileQueries,
  result: {
    authority: VerifiedProfileAuthority;
    profiles: ReadonlyMap<string, VerifiedProfile>;
    /** When each subject's evidence was obtained; an answer known since
     * outranks it. */
    at?: ReadonlyMap<string, number>;
  },
  wanted: readonly string[],
  revision: number,
) {
  if (result.authority !== profiles.verifiedAuthority?.()) return;
  const found = foundFor(profiles, result.authority);
  const now = Date.now();
  for (const pubkey of wanted) {
    const at = result.at?.get(pubkey) ?? now;
    const held = found.get(pubkey);
    const order = signedOrder(result.profiles.get(pubkey), held?.profile);
    if (order === undefined ? (held?.at ?? -Infinity) > at : order < 0)
      continue;
    found.delete(pubkey);
    if (!superseded(profiles, pubkey, revision))
      found.set(pubkey, { profile: result.profiles.get(pubkey), at });
  }
  for (const pubkey of found.keys()) {
    if (found.size <= PROFILE_CACHE_BASE) break;
    found.delete(pubkey);
  }
  lookupVersion += 1;
  for (const listener of lookupListeners) listener();
}

/**
 * Whether some of `people` still wait for their verified names under the
 * current authority: neither the shared profiles nor these lookups have
 * answered for them within `freshMs`, or a search answered since their lookup.
 * Until then a namesake check over them is incomplete.
 */
export function namesPending(
  session: VerifiedNamesSession,
  people: readonly { pubkey: string; isAgent?: boolean | undefined }[],
  freshMs = FRESH_MS,
) {
  const { profiles } = session;
  const authority = profiles.verifiedAuthority?.();
  if (!authority || !session.directMessages?.verified) return false;
  const current = lookups.get(profiles);
  const known = profiles.snapshot();
  const searched = session.directMessages.searched;
  const now = Date.now();
  return people.some(
    ({ pubkey, isAgent }) =>
      !isAgent &&
      !known.get(pubkey)?.verified &&
      !profiles.verifiedHeld?.(pubkey) &&
      (!(
        current?.authority === authority &&
        now - (current.found.get(pubkey)?.at ?? -Infinity) < freshMs
      ) ||
        !!searched?.(pubkey, authority)),
  );
}

/** A person's verified name as these lookups or the shared profiles hold it
 * now, for matching a page a hook has already named. */
export function verifiedName(profiles: ProfileQueries, pubkey: string) {
  const shared = profiles.snapshot().get(pubkey)?.verified;
  if (shared || profiles.verifiedHeld?.(pubkey)) return shared;
  const authority = profiles.verifiedAuthority?.();
  const current = authority && lookups.get(profiles);
  return current && current.authority === authority
    ? current.found.get(pubkey)?.profile
    : undefined;
}

/**
 * The names the relay's people search finds `person` by: their profile name
 * and handle and, once their verified profile is known here, its names. A
 * local filter over searched people matches these, so it keeps whoever the
 * relay would return.
 */
export function searchedNames(
  profiles: ProfileQueries,
  person: {
    pubkey: string;
    name: string;
    username?: string | undefined;
    /** Names a search found them by at shared `revision` and time `at`,
     * kept while `authority` stands and no newer shared head or lookup
     * replaces them. */
    searchedAs?: {
      authority: VerifiedProfileAuthority;
      revision: number;
      at: number;
      /** When the head the names come from was signed. */
      signedAt?: number | undefined;
      headId?: string | undefined;
      names: readonly string[];
    };
  },
) {
  const verified = verifiedName(profiles, person.pubkey);
  const searched = person.searchedAs;
  const authority = profiles.verifiedAuthority?.();
  const current = lookups.get(profiles);
  const entry =
    current?.authority === authority
      ? current?.found.get(person.pubkey)
      : undefined;
  const order = signedOrder(entry?.profile, searched);
  const outdated =
    !!entry &&
    !!searched &&
    (order === undefined ? entry.at >= searched.at : order > 0);
  return [
    person.name,
    person.username,
    ...(searched &&
    searched.authority === authority &&
    !superseded(profiles, person.pubkey, searched.revision) &&
    !outdated
      ? searched.names
      : []),
    verified?.displayName,
    verified?.fullName,
    verified?.username,
  ].filter((name): name is string => !!name);
}

/** A searched person as its community verified them, when it has. */
export type VerifiedPerson<T> = T & {
  /** The verified full name, shown beside the row's detail. */
  fullName?: string | undefined;
  /** The profile name and handle the search found them by, and the verified
   * display name, kept as match keys whichever name labels them. */
  profileNames?: readonly string[] | undefined;
};

/**
 * `people` named by their verified names: the shared profiles' first, then
 * this search's. A person with neither is returned as is, and so is the
 * array when nobody changes.
 */
export function withVerifiedNames<
  T extends { pubkey: string; name: string; username?: string | undefined },
>(
  people: readonly T[],
  page: ReadonlyMap<string, VerifiedProfile>,
  shared: ReadonlyMap<string, { verified?: VerifiedProfile | undefined }>,
  preference: NamePreference = namePreference(),
): readonly VerifiedPerson<T>[] {
  let changed = false;
  const named = people.map((person): VerifiedPerson<T> => {
    const verified =
      shared.get(person.pubkey)?.verified ?? page.get(person.pubkey);
    if (!verified) return person;
    changed = true;
    return {
      ...person,
      name: verifiedLabel(verified, preference),
      username: verified.username,
      ...(verified.fullName ? { fullName: verified.fullName } : {}),
      profileNames: [person.name, person.username, verified.displayName].filter(
        (name): name is string => !!name,
      ),
    };
  });
  return changed ? named : people;
}
