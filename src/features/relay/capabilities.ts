import { MEMBERSHIP_AUTHORITY_EXTENSION } from "./membership-authority";
import { verifiedProfileAuthority } from "./verified-profile";

/** The transport features a relay's NIP-11 document advertises, shared by
 * every transport built from it. */
export function relayCapabilities(info: Record<string, unknown>) {
  const extensions = Array.isArray(info.supported_extensions)
    ? info.supported_extensions
    : [];
  const artifacts = info.artifacts as
    | { sync?: { version?: unknown } }
    | undefined;
  return {
    // NIP-CL: the relay keeps channel labels and answers label lookups.
    ...(extensions.includes("nip-cl")
      ? { channelIdentity: true as const }
      : {}),
    ...(extensions.includes(MEMBERSHIP_AUTHORITY_EXTENSION)
      ? { membershipAuthority: true as const }
      : {}),
    ...(extensions.includes("buzz-search-sort")
      ? { searchSort: true as const }
      : {}),
    ...(extensions.includes("buzz-dm-agents")
      ? { directMessageAgents: true as const }
      : {}),
    ...(extensions.includes("buzz-search-from")
      ? { searchFrom: true as const }
      : {}),
    ...(artifacts?.sync?.version === 1 ? { artifactSync: true as const } : {}),
    verifiedProfiles: verifiedProfileAuthority(info),
  };
}
