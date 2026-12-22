import type { PanelProps } from "../../features/panels/service";
import { profileTarget } from "../../features/profiles/target";
import {
  agentOwnerLabel,
  ownerProfileButtonLabel,
  useArrivesLate,
} from "../../features/profiles/owner-label";
import type { RelaySession } from "../../features/relay/session";
import { Button } from "../../shared/design-system/ui/Button";
import styles from "./Profiles.module.css";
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
  const name = agentOwnerLabel(owner, viewer, known ?? "");
  const target = profileTarget(owner);
  return (
    <section
      aria-label="Agent identity"
      className={`${styles.agentIdentity}${late && !self ? " buzz-arrive" : ""}`}
    >
      <div>
        {target && context?.canOpen(target) ? (
          <Button
            size="compact"
            variant="ghost"
            aria-label={ownerProfileButtonLabel(name, known ?? "", self)}
            onClick={() => (context.push ?? context.open)(target)}
          >
            {name}
          </Button>
        ) : (
          name
        )}
      </div>
    </section>
  );
}
