// Owner/admin requests through the selected community adapter. Roles come from
// the shared roster reader; the relay decides every change.
import { communityRequest } from "../../features/communities/api";
import { communityDestination } from "../../features/communities/destination";
import {
  parsePastedInvite,
  pastedInviteError,
} from "../../features/communities/invite-link";
import {
  MAINTAINER,
  type Member,
  type Role,
} from "../../features/communities/roster";

export {
  MAINTAINER,
  MEMBERSHIP_KIND,
  membersFromSnapshot,
  type Member,
  type Role,
} from "../../features/communities/roster";

export type Invite = {
  invite_id: string;
  code: string;
  url: string;
  /** Unix seconds, or null for a link that never expires. */
  expires_at: number | null;
  max_uses: number | null;
  uses_remaining: number | null;
};
/** A listed invite; the relay never returns its code. */
export type InviteSummary = {
  id: string;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  max_uses: number | null;
  use_count: number;
  revoked_at: number | null;
  status: "active" | "revoked" | "expired" | "exhausted";
};
export type InvitePage = {
  invites: InviteSummary[];
  next_before: string | null;
};
export type MemberChange =
  | { action: "add" | "role"; pubkey: string; role: "admin" | "member" }
  | { action: "remove"; pubkey: string }
  | { action: "grant"; pubkey: string; grant: string; enabled: boolean };

export type Action =
  | "promote"
  | "demote"
  | "appoint-maintainer"
  | "remove-maintainer"
  | "remove";
/** Actions the relay's permission matrix would allow `actor` to take on
 * `target`. Owners and admins appoint maintainers among ordinary members;
 * owners and admins already hold everything a maintainer can do. */
export function allowedActions(
  actor: Role | undefined,
  target: Member,
  self: boolean,
  supportsMaintainerGrants: boolean,
): Action[] {
  if (self || target.role === "owner") return [];
  if (actor !== "owner" && actor !== "admin") return [];
  const maintainer: Action[] =
    supportsMaintainerGrants && target.role === "member"
      ? [
          target.grants.includes(MAINTAINER)
            ? "remove-maintainer"
            : "appoint-maintainer",
        ]
      : [];
  if (actor === "admin")
    return target.role === "member" ? [...maintainer, "remove"] : [];
  return [
    target.role === "admin" ? "demote" : "promote",
    ...maintainer,
    "remove",
  ];
}

/**
 * Mints a link; a null `ttl_secs` makes one that never expires, and `confirm`
 * acknowledges that on a relay requiring membership.
 */
export const mintInvite = (
  community: string,
  ttl_secs: number | null,
  max_uses: number | null,
  confirm = false,
) =>
  communityRequest<Invite>(
    community,
    "invite",
    ttl_secs === null
      ? {
          never_expires: true,
          ...(confirm && { confirm_never_expires: true }),
          max_uses,
        }
      : { ttl_secs, max_uses },
  );

/** One page of the community's invites, newest first. */
export const listInvites = (community: string, before?: string) =>
  communityRequest<InvitePage>(community, "invites", before ? { before } : {});

export const revokeInvite = (
  community: string,
  target: { id: string } | { code: string },
) =>
  communityRequest<{ id: string; revoked_at: number }>(
    community,
    "invite-revoke",
    target,
  );

/** The code in a pasted link to this community, or why it can't be revoked here. */
export function pastedInviteCode(
  community: string,
  input: string,
): { code: string } | { error: string } {
  const link = parsePastedInvite(input);
  if (!link?.code)
    return { error: pastedInviteError(input.trim(), "Paste an invite link.") };
  if (link.community !== communityDestination(community).url)
    return { error: "This invite link is for a different community." };
  return { code: link.code };
}

/** Whether a roster shows `change` applied. */
export function reflects(change: MemberChange) {
  return (members: readonly Member[]) => {
    const member = members.find(({ pubkey }) => pubkey === change.pubkey);
    switch (change.action) {
      case "remove":
        return !member;
      // Adding someone who is already a member keeps their role.
      case "add":
        return !!member;
      case "grant":
        return (
          !!member && member.grants.includes(change.grant) === change.enabled
        );
      default:
        return member?.role === change.role;
    }
  };
}

export async function changeMember(community: string, change: MemberChange) {
  const receipt = await communityRequest<{
    accepted?: boolean;
    message?: string;
  }>(community, "member", change);
  if (!receipt.accepted)
    throw new Error(receipt.message || "The relay did not accept the change");
}
