import type { PanelProps } from "../../features/panels/service";
import { profileTarget } from "../../features/profiles/target";
import {
  ownerProfileButtonLabel,
  useArrivesLate,
} from "../../features/profiles/owner-label";
import type { RelaySession } from "../../features/relay/session";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { UserIcon } from "../../shared/design-system/icons";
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
  const { known } = useProfileNames(session, owner);
  const self = owner === viewer;
  const late = useArrivesLate(self || !!known);
  if (!self && !known) return null;
  const name = self ? "You" : (known ?? "");
  const target = profileTarget(owner);
  const row = (
    <>
      <span className={styles.icon}>
        <UserIcon size={24} />
      </span>
      <span className={styles.content}>
        <span className="text-body">Owner</span>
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
          aria-label={ownerProfileButtonLabel(
            `Owner ${name}`,
            known ?? "",
            self,
          )}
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
