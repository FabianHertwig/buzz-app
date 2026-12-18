import { useEffect, useSyncExternalStore } from "react";
import { managesCommunity } from "../../features/communities/roster";
import { UsersPlusIcon } from "../../shared/design-system/icons";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import type { CommunityMembership } from "../moderation/membership";
import styles from "./ChannelMembersDialog.module.css";

/**
 * For a community owner or admin only, points to where they invite someone
 * who isn't in the community yet. Invites admit people to the community, not
 * to this channel, so they are made in one place: the community's Invite tab
 * in Settings.
 */
export function ChannelInviteSection({
  membership,
  onInvite,
}: {
  membership: CommunityMembership;
  /** Opens the community's Invite tab in Settings. */
  onInvite(): void;
}) {
  const currentRole = () => membership.snapshot().role;
  const role = useSyncExternalStore(
    membership.subscribe,
    currentRole,
    currentRole,
  );
  useEffect(() => membership.ensure(), [membership]);
  if (!managesCommunity(role)) return null;
  return (
    <div className={styles.memberGroup}>
      <NavigationItem
        label="Invite people to the community"
        icon={
          <span className={styles.accessIcon}>
            <UsersPlusIcon size={20} aria-hidden="true" />
          </span>
        }
        onClick={onInvite}
      />
    </div>
  );
}
