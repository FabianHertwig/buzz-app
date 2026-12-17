import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useIdentityNames } from "../../features/identity-names/react";
import { profileName } from "../../features/relay/profiles";
import { useProfileGeneration } from "../../features/relay/react";
import type { RelaySession } from "../../features/relay/session";
import { avatarMedia } from "../../shared/avatar-source";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { INTEGRATION_SOURCE_TAG } from "./message-data";

type Session = RelaySession;

export type Integration = Readonly<{
  agent: string;
  /** The source profile's name; absent when the profile has none the
   * profile directory would display. */
  name: string | undefined;
  owner?: string;
}>;

export function parseIntegration(
  event: Readonly<{
    pubkey: string;
    content: string;
    tags: readonly (readonly string[])[];
  }>,
) {
  let name: string | undefined;
  try {
    const profile = JSON.parse(event.content) as {
      name?: unknown;
      display_name?: unknown;
    };
    name = profileName(profile.display_name) ?? profileName(profile.name);
  } catch {}
  return { agent: event.pubkey, name };
}

const PAGE = 200;

export async function readIntegrationSources(
  session: Pick<Session, "readRemote">,
  pages = 50,
) {
  const found: Awaited<ReturnType<Session["readRemote"]>>[number][] = [];
  const seen = new Set<string>();
  let until: number | undefined;
  for (let page = 0; page < pages; page++) {
    const events = await session.readRemote([
      {
        kinds: [0],
        "#t": [INTEGRATION_SOURCE_TAG],
        limit: PAGE,
        ...(until !== undefined && { until }),
      },
    ]);
    const fresh = events.filter((event) => !seen.has(event.id));
    for (const event of fresh) seen.add(event.id);
    found.push(...fresh);
    if (events.length < PAGE || !fresh.length) break;
    until = Math.min(...events.map((event) => event.created_at));
  }
  return found;
}

export async function latestIntegrationSources(
  session: Pick<Session, "readRemote">,
) {
  const latest = new Map<
    string,
    Awaited<ReturnType<typeof readIntegrationSources>>[number]
  >();
  for (const event of await readIntegrationSources(session))
    if ((latest.get(event.pubkey)?.created_at ?? -1) < event.created_at)
      latest.set(event.pubkey, event);
  return [...latest.values()].map(parseIntegration);
}

const noSubscribe = () => () => {};
const sortedKey = (ids: readonly (string | undefined)[]) =>
  [...new Set(ids.filter((id): id is string => !!id))].sort().join(",");

export type Identity = Readonly<{
  pubkey: string;
  name: string;
  picture: string | undefined;
  agent: boolean;
}>;

/** Names and pictures identities the way the rest of the app does: names
 * through the shared resolver, falling back to the loaded profile name, the
 * caller's fallback, then an abbreviated npub; pictures from the loaded
 * profile. Reads the profiles of `ids` that aren't loaded yet, within the
 * directory's budget, reserving room for them while mounted. */
export function useIdentities(
  session: Pick<Session, "profiles" | "names" | "media">,
  ids: readonly (string | undefined)[],
) {
  const { profiles, media } = session;
  const key = sortedKey(ids);
  const generation = useProfileGeneration(profiles);
  useEffect(() => {
    void generation;
    if (!key) return;
    const wanted = key.split(",");
    const release = profiles.reserve?.(wanted.length);
    void profiles
      .ensure(wanted.slice(0, profiles.limit?.()), "background")
      .catch(() => {});
    return release;
  }, [profiles, key, generation]);
  const snapshot = useSyncExternalStore(profiles.subscribe, profiles.snapshot);
  const resolveName = useIdentityNames(session.names);
  return useCallback(
    (pubkey: string, fallback?: string, agent?: boolean): Identity => {
      const profile = snapshot.get(pubkey);
      return {
        pubkey,
        name: resolveName(
          pubkey,
          (!profile?.nameIsFallback && profile?.name) ||
            fallback ||
            (abbreviatedPublicKey(pubkey) ?? pubkey.slice(0, 8)),
        ),
        picture: avatarMedia(profile?.picture, media) || undefined,
        agent: agent ?? !!profile?.isAgent,
      };
    },
    [resolveName, snapshot, media],
  );
}

/** "Yours", "Owner <name>" or "Unknown owner" for an integration's owner,
 * where only text fits, such as a select option. */
export const ownerLabel = (
  viewer: string | undefined,
  owner: string | undefined,
  identity: (pubkey: string) => Identity,
) =>
  !owner
    ? "Unknown owner"
    : owner === viewer
      ? "Yours"
      : `Owner ${identity(owner).name}`;

/** Channel names from the channel store, including open channels the viewer
 * hasn't joined, which it looks up while mounted, as channel links do. Falls
 * back to the ID's first characters while a name is unknown or withheld. */
export function useChannelNames(
  channels: Session["channels"] | undefined,
  ids: readonly string[],
) {
  const key = sortedKey(ids);
  const answer = useSyncExternalStore(
    channels?.subscribeList ?? noSubscribe,
    () =>
      JSON.stringify([
        channels?.list().status === "ready",
        key.split(",").map((id) => {
          const reference = id ? channels?.describe?.(id) : undefined;
          return reference?.state === "found" ? reference.name : "";
        }),
      ]),
  );
  const [ready, names] = useMemo(
    () => JSON.parse(answer) as [boolean, string[]],
    [answer],
  );
  useEffect(() => {
    const refer = channels?.refer;
    if (!ready || !key || !refer) return;
    const releases = key.split(",").map((id) => refer(id));
    return () => {
      for (const release of releases) release();
    };
  }, [channels, key, ready]);
  const byId = useMemo(
    () => new Map(key.split(",").map((id, index) => [id, names[index]])),
    [key, names],
  );
  return useCallback((id: string) => byId.get(id) || id.slice(0, 8), [byId]);
}

export function useIntegrations(
  session: Session,
  extra: readonly string[] = [],
  revision = 0,
) {
  const [found, setFound] = useState<readonly Integration[]>();
  const [error, setError] = useState("");
  const named = [...new Set(extra)].sort().join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new revision reads again.
  useEffect(() => {
    let live = true;
    const sources = readIntegrationSources(session);
    const others = named
      ? session.readRemote([
          { kinds: [0], authors: named.split(","), limit: 200 },
        ])
      : Promise.resolve([]);
    Promise.all([sources, others])
      .then(([tagged, named]) => {
        if (!live) return;
        const latest = new Map<string, (typeof tagged)[number]>();
        for (const event of [...tagged, ...named])
          if ((latest.get(event.pubkey)?.created_at ?? -1) < event.created_at)
            latest.set(event.pubkey, event);
        setFound([...latest.values()].map(parseIntegration));
        setError("");
      })
      .catch(
        (reason) =>
          live &&
          setError(reason instanceof Error ? reason.message : String(reason)),
      );
    return () => {
      live = false;
    };
  }, [session, named, revision]);
  const profiles = session.profiles;
  const agents =
    found
      ?.map((entry) => entry.agent)
      .sort()
      .join(",") ?? "";
  const owners = useSyncExternalStore(profiles.subscribe, () =>
    agents
      .split(",")
      .map((agent) => profiles.owner?.(agent) ?? "")
      .join(","),
  );
  useEffect(() => {
    if (agents) void profiles.ensure(agents.split(",")).catch(() => {});
  }, [profiles, agents]);
  const integrations = useMemo(() => {
    const verified = new Map(
      agents
        .split(",")
        .map((agent, index) => [agent, owners.split(",")[index] || undefined]),
    );
    return found?.map((entry) => ({
      ...entry,
      owner: verified.get(entry.agent),
    }));
  }, [found, agents, owners]);
  return { integrations, error };
}
