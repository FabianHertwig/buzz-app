// Community membership roles from the relay-signed NIP-43 kind 13534 roster.
// Roles here only shape the UI; the relay decides every privileged change.
import type { EventData, ReadFilter } from "../relay/events";
import type { ReadOptions } from "../relay/reader";

export type Role = "owner" | "admin" | "member";
/** A community grant held independently of `role`, such as `maintainer`. */
export type Grant = string;
export type Member = { pubkey: string; role: Role; grants: readonly Grant[] };

export const MEMBERSHIP_KIND = 13534;
export const MAINTAINER: Grant = "maintainer";
export const MODERATOR: Grant = "moderator";
const ROLES: readonly string[] = ["owner", "admin", "member"];
const GRANT = /^[a-z][a-z0-9_-]{0,31}$/;

/** Members from the relay-signed snapshot (`["member", pubkey, role]` tags),
 * with the grants its `["grant", pubkey, name]` tags give them. A snapshot an
 * older relay wrote carries no grant tags, so its members hold none. */
export function membersFromSnapshot(
  event: EventData,
  relayAuthor: string,
): Member[] {
  if (event.kind !== MEMBERSHIP_KIND || event.pubkey !== relayAuthor)
    throw new Error("Member list is not signed by this community");
  const members = new Map<string, Member>();
  for (const [name, pubkey, role] of event.tags) {
    if (name !== "member" || !pubkey || !/^[0-9a-f]{64}$/.test(pubkey))
      continue;
    if (members.has(pubkey)) continue;
    members.set(pubkey, {
      pubkey,
      role: role && ROLES.includes(role) ? (role as Role) : "member",
      grants: [],
    });
  }
  for (const [name, pubkey, grant] of event.tags) {
    const member = name === "grant" && pubkey ? members.get(pubkey) : undefined;
    if (member && grant && GRANT.test(grant) && !member.grants.includes(grant))
      member.grants = [...member.grants, grant];
  }
  return [...members.values()];
}

/** The slice of a relay session a roster read needs: its reader, and the
 * relay signing key its session contract already carries. */
export type RosterReader = {
  /** The community's relay signing key; absent while the session is offline. */
  relayAuthor: string | undefined;
  read(
    filters: readonly ReadFilter[],
    settings?: ReadOptions,
  ): Promise<readonly EventData[]>;
};

/** One fresh roster read through the community's own session, verified
 * against the authority that session already holds, so no second session
 * contract request is made. Null means the community publishes no member
 * list, so it has no roles to derive. */
export async function readRoster(
  session: RosterReader,
  signal?: AbortSignal,
): Promise<Member[] | null> {
  const author = session.relayAuthor;
  if (!author) throw new Error("Community authority unavailable");
  const events = await session.read(
    [{ kinds: [MEMBERSHIP_KIND], authors: [author], limit: 1 }],
    { fresh: true, ...(signal ? { signal } : {}) },
  );
  const latest = [...events].sort((a, b) => b.created_at - a.created_at)[0];
  return latest ? membersFromSnapshot(latest, author) : null;
}

export const managesCommunity = (role: Role | undefined) =>
  role === "owner" || role === "admin";

/** Owners, admins and maintainers can create shared channels when creation is limited. */
export const maintainsCommunity = (member: Member | undefined) =>
  !!member &&
  (managesCommunity(member.role) || member.grants.includes(MAINTAINER));
