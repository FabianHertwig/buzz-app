// Who may create shared channels in a community, from its public NIP-11
// document. Shapes the UI only: the relay refuses a shared channel from
// anyone the policy leaves out, so a stale answer can never grant creation.
import { useEffect, useSyncExternalStore } from "react";
import { communityRequest } from "../../features/communities/api";
import { readPublicRelayInfo } from "../../features/communities/community-icon";
import { maintainsCommunity } from "../../features/communities/roster";
import type { CommunityMembership } from "./membership";

export type ChannelCreation = "members" | "maintainers";

const TTL = 5 * 60_000;
type Snapshot = Readonly<{
  verifiedPolicy: ChannelCreation | undefined;
  discovered: boolean;
  supportsMaintainerGrants: boolean;
  error?: string;
  nextReadAt: number;
}>;
type Entry = {
  snapshot?: Snapshot;
  read?: Promise<ChannelCreation | undefined>;
};
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

const READ_ERROR = "Could not read who can create channels.";

function loadChannelCreation(
  community: string,
  fresh = false,
): Promise<ChannelCreation | undefined> {
  const entry = entries.get(community) ?? {};
  entries.set(community, entry);
  if (entry.read) {
    if (fresh)
      return entry.read.then(() => loadChannelCreation(community, true));
    return entry.read;
  }
  if (
    !fresh &&
    entry.snapshot &&
    !entry.snapshot.error &&
    performance.now() < entry.snapshot.nextReadAt
  )
    return Promise.resolve(entry.snapshot.verifiedPolicy);
  entry.read = readPublicRelayInfo(community, AbortSignal.timeout(12_000), {
    fresh,
  })
    .then(
      (info) => {
        const policy = info.channel_creation;
        const verifiedPolicy =
          policy === "members" || policy === "maintainers" ? policy : undefined;
        const previous = entry.snapshot?.verifiedPolicy;
        const missingPolicy =
          verifiedPolicy === undefined && previous !== undefined;
        entry.snapshot = {
          verifiedPolicy: verifiedPolicy ?? previous,
          discovered: true,
          ...(missingPolicy ? { error: READ_ERROR } : {}),
          supportsMaintainerGrants:
            Array.isArray(info.supported_extensions) &&
            info.supported_extensions.includes("buzz-community-maintainers"),
          nextReadAt: performance.now() + TTL,
        };
        return verifiedPolicy;
      },
      () => {
        entry.snapshot = {
          verifiedPolicy: entry.snapshot?.verifiedPolicy,
          discovered: entry.snapshot?.discovered ?? false,
          supportsMaintainerGrants: false,
          error: READ_ERROR,
          nextReadAt: performance.now() + TTL,
        };
        return undefined;
      },
    )
    .finally(() => {
      delete entry.read;
      notify();
    });
  return entry.read;
}

export class ChannelCreationUnconfirmed extends Error {
  constructor(
    message: string,
    readonly requested: ChannelCreation,
  ) {
    super(message);
  }
}

/** Sends the owner/admin kind 9037 change, then re-reads what the relay serves. */
export async function saveChannelCreation(
  community: string,
  value: ChannelCreation,
) {
  const receipt = await communityRequest<{
    accepted?: boolean;
    message?: string;
  }>(community, "settings", { channel_creation: value });
  if (!receipt.accepted)
    throw new Error(receipt.message || "The relay did not accept the change");
  const confirmed = await loadChannelCreation(community, true);
  if (confirmed === undefined)
    throw new ChannelCreationUnconfirmed(
      "The relay accepted the change, but its policy could not be refreshed.",
      value,
    );
  if (confirmed !== value)
    throw new ChannelCreationUnconfirmed(
      "The relay accepted the change, but has not reported the requested policy. Try again.",
      value,
    );
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useChannelCreation(community: string | undefined) {
  const snapshot = useSyncExternalStore(subscribe, () =>
    community ? entries.get(community)?.snapshot : undefined,
  );
  useEffect(() => {
    if (community) void loadChannelCreation(community);
  }, [community]);
  useEffect(() => {
    if (!community || !snapshot) return;
    const timer = setTimeout(
      () => void loadChannelCreation(community),
      Math.max(0, Math.ceil(snapshot.nextReadAt - performance.now())),
    );
    return () => clearTimeout(timer);
  }, [community, snapshot]);
  return {
    policy:
      snapshot?.verifiedPolicy ??
      (snapshot?.discovered ? "members" : undefined),
    supportsPolicyEdits:
      snapshot?.verifiedPolicy !== undefined && !snapshot.error,
    supportsMaintainerGrants: snapshot?.supportsMaintainerGrants === true,
    /** A successful read found no policy: this relay predates it. */
    unsupported:
      !!snapshot?.discovered &&
      !snapshot.error &&
      snapshot.verifiedPolicy === undefined,
    readError: snapshot?.error,
    retry: () => community && loadChannelCreation(community, true),
  };
}

/**
 * Whether the viewer may create shared channels, or why not. Unknown policy
 * or roster leaves creation offered: the relay still decides.
 */
export function useSharedChannelCreation(
  community: string | undefined,
  membership: CommunityMembership | undefined,
): { allowed: boolean; reason?: string } {
  const { policy } = useChannelCreation(community);
  const requiredMembership = policy === "maintainers" ? membership : undefined;
  const roster = useSyncExternalStore(
    requiredMembership?.subscribe ?? subscribe,
    () => requiredMembership?.snapshot(),
  );
  useEffect(() => requiredMembership?.ensure(), [requiredMembership]);
  if (
    roster?.status !== "ready" ||
    !roster.members ||
    maintainsCommunity(roster.self)
  )
    return { allowed: true };
  return {
    allowed: false,
    reason:
      "Only community maintainers, admins and the owner can create shared channels here. You can create a private channel for yourself.",
  };
}
