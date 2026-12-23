import { useSyncExternalStore } from "react";
import { remoteExecutionDetail } from "../agents/execution-location";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import type { ComposerSession } from "./composer-session";
import type { RelaySession } from "../relay/session";
import { useProfileOwner } from "../profiles/useProfileOwner";
import {
  agentOwnerLabel,
  knownOwnerName,
  useArrivesLate,
} from "../profiles/owner-label";
import { CloudIcon } from "../../shared/design-system/icons";
import iconStyles from "./RemoteAgentHint.module.css";
import styles from "./Messages.module.css";

const noSubscribe = () => () => {};

type RemoteAgentProps = {
  session?: Pick<ComposerSession, "viewer" | "agentChoices"> | undefined;
  viewer: string | undefined;
  pubkey: string;
};

/** Execution evidence in this inventory belongs to the session's owner. */
function useRemoteDetail({ session, viewer, pubkey }: RemoteAgentProps) {
  const choices =
    viewer && viewer === session?.viewer ? session?.agentChoices : undefined;
  return useSyncExternalStore(
    choices?.subscribe ?? noSubscribe,
    () => {
      const agent = choices
        ?.snapshot()
        .identities.find((choice) => choice.pubkey === pubkey);
      return remoteExecutionDetail(agent?.execution, agent?.runtime);
    },
    () => undefined,
  );
}

export function RemoteWorkIcon({
  active,
  ...props
}: RemoteAgentProps & { active: boolean }) {
  return useRemoteDetail(props) ? (
    <CloudIcon
      className={iconStyles.cloud}
      data-active={active || undefined}
      size={16}
      aria-hidden="true"
    />
  ) : null;
}

export function RemoteAgentHint(props: RemoteAgentProps) {
  const detail = useRemoteDetail(props);
  return detail ? (
    <Tooltip content={detail}>
      <span
        className={styles.authorOwner}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need access to the execution details in the tooltip.
        tabIndex={0}
      >
        <span aria-hidden="true">· </span>
        Remote
      </span>
    </Tooltip>
  ) : null;
}

type ProfileOwner = ReturnType<typeof useProfileOwner>;

/** A verified owner's badge: `Your agent` for the viewer's own agents,
 * otherwise `<Owner>’s agent` once the owner's name is known. */
export function AgentOwnerBadge({
  owner,
  viewer,
  resolveName,
}: {
  owner: ProfileOwner;
  viewer: string | undefined;
  resolveName: (pubkey: string, fallback: string) => string;
}) {
  const name = knownOwnerName(owner?.profile);
  const own = owner?.id === viewer;
  const late = useArrivesLate(!!owner && (own || !!name));
  if (!owner || (!own && !name)) return null;
  const label = agentOwnerLabel(
    owner.id,
    viewer,
    name ? resolveName(owner.id, name) : "",
  );
  return (
    <Badge truncate title={label} arrive={late && !own}>
      {label}
    </Badge>
  );
}

/** `Your agent` or `<Owner>’s agent` beside any agent with a verified owner. */
export function AgentOwnerHint({
  session,
  viewer,
  pubkey,
  resolveName,
}: {
  session: Pick<RelaySession, "profiles"> | undefined;
  viewer: string | undefined;
  pubkey: string;
  resolveName: (pubkey: string, fallback: string) => string;
}) {
  const owner = useProfileOwner(session, pubkey);
  return (
    <AgentOwnerBadge
      key={pubkey}
      owner={owner}
      viewer={viewer}
      resolveName={resolveName}
    />
  );
}
