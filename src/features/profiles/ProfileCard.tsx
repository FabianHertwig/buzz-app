import { useEffect, useSyncExternalStore } from "react";
import { AvatarArtworkContext } from "../../shared/design-system/ui/Avatar";
import { RobotIcon } from "../../shared/design-system/icons";
import { AgentAvatar } from "../agents/AgentAvatar";
import { agentAvatars } from "../agents/avatar-packs";
import {
  PackedAgentAvatar,
  PackedAvatarsTogether,
} from "../agents/PackedAgentAvatar";
import { usePresenceStatus } from "../presence/react";
import type { RelaySession } from "../relay/session";
import { UserStatusDisplay } from "../user-status/StatusDisplay";
import {
  otherVerifiedName,
  useNamePreference,
  verifiedLabel,
} from "./name-preference";
import { ProfileBackdrop } from "./ProfileBackdrop";
import { ProfileLocalTime } from "./ProfileLocalTime";
import { useAvatarAnimation } from "./use-avatar-preview";
import { usePlayWhilePointedAt } from "./use-pointed-play";
import styles from "./ProfileCard.module.css";

export type ProfileCardProps = {
  pubkey: string;
  name: string;
  /** The picture to show, already resolved through the session's media. */
  picture: string | undefined;
  /** The profile's picture as published, which may be a built-in animated
   * avatar or name an uploaded animation. An agent's plays once each time the
   * card becomes active, and again when pointed at. */
  avatarSource?: string | undefined;
  agent: boolean;
  session: RelaySession | undefined;
  /** Limits an agent's working state to one conversation. */
  channelId?: string | undefined;
  /** False while the card is closing or beside the one in front. */
  active?: boolean;
};

/** The verified name this reader does not go by. Mounted only in a
 * card on screen, so closed rows never subscribe to the directory. */
function OtherName({
  session,
  pubkey,
}: {
  session: RelaySession;
  pubkey: string;
}) {
  const verified = useSyncExternalStore(
    session.profiles.subscribe,
    () => session.profiles.snapshot().get(pubkey)?.verified,
  );
  const preference = useNamePreference();
  const otherName =
    verified &&
    otherVerifiedName(verifiedLabel(verified, preference), verified);
  return otherName ? (
    <div className="text-caption text-secondary">{otherName}</div>
  ) : null;
}

/** Their shared local time, read only while the card is on screen. */
function LocalTime({
  session,
  pubkey,
}: {
  session: RelaySession;
  pubkey: string;
}) {
  const timeZone = useSyncExternalStore(
    session.profiles.subscribe,
    () => session.profiles.snapshot().get(pubkey)?.tz,
  );
  return (
    <ProfileLocalTime
      timeZone={timeZone}
      className="text-caption text-secondary"
    />
  );
}

/** Who someone is at a glance: their photo with presence, name, verified
 * name, local time and status. It holds no controls and draws no outer
 * surface, so a preview, a button or a carousel can each frame it. */
export function ProfileCard({
  pubkey,
  name,
  picture,
  avatarSource,
  agent,
  session,
  channelId,
  active = true,
}: ProfileCardProps) {
  // Someone found by a search is not in the shared directory yet, which holds
  // the local time and picture shown here.
  useEffect(() => {
    void session?.profiles.ensure([pubkey]).catch(() => {});
  }, [session, pubkey]);
  // An avatar beside a message stays still; an agent's card plays it once each
  // time it becomes active, and again when the portrait there is pointed at.
  const [play, point] = usePlayWhilePointedAt(
    {},
    active ? (avatarSource ?? "") : undefined,
  );
  const pack = agent
    ? agentAvatars.find((avatar) => avatar.url === avatarSource)
    : undefined;
  const animation = useAvatarAnimation(
    agent ? avatarSource : undefined,
    undefined,
    session?.media,
    play,
  );
  const presence = usePresenceStatus(session?.presence, pubkey, true);
  const portrait = (
    <AgentAvatar
      session={session}
      agentPubkey={pubkey}
      channelId={channelId}
      src={picture}
      animation={animation}
      alt=""
      fallback={name}
      size="fill"
      shape={agent ? "squircle" : "circle"}
      artworkSurface={agent ? "transparent" : "subtle"}
      statusBadge={presence === "unknown" ? undefined : presence}
    />
  );
  return (
    <div className={styles.lockup} data-no-picture={!picture || undefined}>
      <PackedAvatarsTogether>
        <div className={styles.backdrop}>
          <ProfileBackdrop src={picture} animation={animation}>
            {pack && (
              <PackedAgentAvatar avatar={pack} fit="cover" play={play} />
            )}
          </ProfileBackdrop>
        </div>
        <div className={styles.artwork}>
          <div className={styles.portrait} {...point}>
            {pack ? (
              <AvatarArtworkContext
                value={() => <PackedAgentAvatar avatar={pack} play={play} />}
              >
                {portrait}
              </AvatarArtworkContext>
            ) : (
              portrait
            )}
          </div>
        </div>
      </PackedAvatarsTogether>
      <div className={styles.identity}>
        <div className={`${styles.name} text-label-sm`}>
          {agent && <RobotIcon aria-label="Agent" size={14} />}
          {name}
        </div>
        {session && <OtherName session={session} pubkey={pubkey} />}
        {session && <LocalTime session={session} pubkey={pubkey} />}
        {session && (
          <UserStatusDisplay session={session} userId={pubkey} size="caption" />
        )}
      </div>
    </div>
  );
}
