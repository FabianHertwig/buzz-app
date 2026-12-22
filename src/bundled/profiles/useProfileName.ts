import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useIdentityNames } from "../../features/identity-names/react";
import { selectProfiles } from "../../features/relay/profile-selection";
import { useProfileGeneration } from "../../features/relay/react";
import type { RelaySession } from "../../features/relay/session";
import { knownOwnerName } from "../../features/profiles/owner-label";
import { formatPublicKey } from "../../shared/identity/public-key";

/** The name to show for `pubkey`, loading its profile in the background
 * unless `load` is false. */
export function useProfileName(
  session: RelaySession,
  pubkey: string,
  options: { load?: boolean } = {},
): string {
  return useProfileNames(session, pubkey, options).shown;
}

/** `shown`, plus `known` once the profile has a real name. */
export function useProfileNames(
  session: RelaySession,
  pubkey: string,
  { load = true }: { load?: boolean } = {},
) {
  const selection = useMemo(
    () => selectProfiles(session.profiles, [pubkey]),
    [session.profiles, pubkey],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  const profileGeneration = useProfileGeneration(session.profiles);
  useEffect(() => {
    void profileGeneration;
    if (!load) return;
    void session.profiles.ensure([pubkey], "background").catch(() => {});
  }, [session, pubkey, profileGeneration, load]);
  const identityName = useIdentityNames(session.names);
  const profile = profiles.get(pubkey);
  const known = knownOwnerName(profile);
  return {
    profile,
    shown: identityName(
      pubkey,
      profile?.name ?? formatPublicKey(pubkey) ?? pubkey,
    ),
    known: known ? identityName(pubkey, known) : undefined,
  };
}
