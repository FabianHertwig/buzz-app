import type { PanelProps } from "../../features/panels/service";
import { profileTarget } from "../../features/profiles/target";
import {
  agentOwnerLabel,
  ownerProfileButtonLabel,
  useArrivesLate,
} from "../../features/profiles/owner-label";
import type { RelaySession } from "../../features/relay/session";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { avatarMedia } from "../../shared/avatar-source";
import styles from "./ProfileInfoBento.module.css";
import { useProfileNames } from "./useProfileName";

export function ProfileAgentIdentity({
  session,
  owner,
  viewer,
  context,
}: {
  session: RelaySession;
  owner: string;
  viewer: string | undefined;
  context: PanelProps["context"];
}) {
  const { known, profile } = useProfileNames(session, owner);
  const ownerName =
    profile?.verified?.fullName ?? profile?.verified?.displayName ?? known;
  const self = owner === viewer;
  const late = useArrivesLate(self || !!ownerName);
  if (!self && !ownerName) return null;
  const name = agentOwnerLabel(owner, viewer, ownerName ?? "");
  const target = profileTarget(owner);
  const row = (
    <>
      <span className={styles.ownerAvatar}>
        <Avatar
          src={avatarMedia(profile?.picture, session.media)}
          size="fill"
          alt=""
          fallback={ownerName ?? name}
        />
      </span>
      <span className={styles.content}>
        <span className={`text-body-sm ${styles.value}`}>{name}</span>
      </span>
    </>
  );
  return (
    <section
      aria-label="Agent identity"
      className={late && !self ? "buzz-arrive" : undefined}
    >
      {target && context?.canOpen(target) ? (
        <SurfaceButton
          type="button"
          className={`${styles.tile} ${styles.copyTile}`}
          aria-label={ownerProfileButtonLabel(name, ownerName ?? "", self)}
          onClick={() => (context.push ?? context.open)(target)}
        >
          {row}
        </SurfaceButton>
      ) : (
        <div className={styles.tile}>{row}</div>
      )}
    </section>
  );
}
