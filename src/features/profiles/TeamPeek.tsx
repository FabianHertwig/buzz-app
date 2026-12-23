import {
  cloneElement,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type RefObject,
} from "react";
import { BellSlashIcon, UsersIcon } from "../../shared/design-system/icons";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { PreviewCard } from "../../shared/design-system/ui/PreviewCard";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import { avatarMedia } from "../../shared/avatar-source";
import { formatPublicKey } from "../../shared/identity/public-key";
import { AgentAvatar } from "../agents/AgentAvatar";
import { usePresenceStatus } from "../presence/react";
import type { RelaySession } from "../relay/session";
import { profileTarget } from "./target";
import { getPointerTracker } from "./ProfilePeek";
import peek from "./ProfilePeek.module.css";
import styles from "./TeamPeek.module.css";

type TeamPeekProps = {
  /** The team's tag. Pressing it opens the same preview hover and focus do. */
  trigger: ReactElement;
  /** The tag sits in an editor, where a press places the caret: only hover
   * opens the preview, and the tag keeps its own semantics. */
  hoverOnly?: boolean;
  name: string;
  /** Who the tag named when it was written, in the team's order. */
  members: readonly string[];
  /** The members its message doesn't notify, marked so in their rows. */
  unnotified?: readonly string[] | undefined;
  session: RelaySession | undefined;
  channelId: string;
  /** The team's own page, only for a viewer who can open it. */
  teamTarget?: string | undefined;
  onOpen(target: string): boolean;
  /** The caller's name rules, such as verified names; else the profile's. */
  resolveName?: ((pubkey: string, fallback: string) => string) | undefined;
};

const noSubscribe = () => () => {};

/** One member. Mounted only in an open preview, so a closed tag never
 * subscribes to presence. */
function Member({
  pubkey,
  notified,
  session,
  channelId,
  resolveName,
  first,
  onOpen,
}: {
  pubkey: string;
  notified: boolean;
  session: RelaySession | undefined;
  channelId: string;
  resolveName: TeamPeekProps["resolveName"];
  first: RefObject<HTMLButtonElement | null> | undefined;
  onOpen(target: string): void;
}) {
  const profile = useSyncExternalStore(
    session?.profiles.subscribe ?? noSubscribe,
    () => session?.profiles.snapshot().get(pubkey),
  );
  const listed = useSyncExternalStore(
    session?.agentChoices.subscribe ?? noSubscribe,
    () =>
      !!session?.agentChoices
        .snapshot()
        .identities.some((agent) => agent.pubkey === pubkey),
  );
  // A team holds agents, so a member still loading keeps an agent's shape.
  const agent = listed || !profile || !!profile.isAgent;
  const presence = usePresenceStatus(session?.presence, pubkey);
  const fallback = profile?.name ?? formatPublicKey(pubkey) ?? "Unknown agent";
  const name = resolveName?.(pubkey, fallback) ?? fallback;
  const target = profileTarget(pubkey, { agent });
  return (
    <li>
      <NavigationItem
        ref={first}
        label={name}
        aria-label={`View ${name} profile${notified ? "" : ", not notified"}`}
        // An icon, so the name keeps the row's width; the label above says it.
        trailing={
          notified ? undefined : (
            <Tooltip content="Not notified">
              <span className={styles.unnotified} aria-hidden="true">
                <BellSlashIcon size={16} />
              </span>
            </Tooltip>
          )
        }
        disabled={!target}
        onClick={() => target && onOpen(target)}
        icon={
          <AgentAvatar
            session={session}
            agentPubkey={pubkey}
            channelId={channelId}
            src={avatarMedia(profile?.picture, session?.media)}
            alt=""
            fallback={name}
            size="small"
            shape={agent ? "squircle" : "circle"}
            statusBadge={presence === "unknown" ? undefined : presence}
          />
        }
      />
    </li>
  );
}

/** Mounted only while the preview portal is open. */
function TeamPeekContent({
  name,
  members,
  unnotified,
  session,
  channelId,
  teamTarget,
  resolveName,
  first,
  onOpen,
}: Omit<TeamPeekProps, "trigger" | "hoverOnly" | "onOpen"> & {
  first: RefObject<HTMLButtonElement | null>;
  onOpen(target: string): void;
}) {
  const profiles = session?.profiles;
  useEffect(() => {
    if (members.length)
      void profiles?.ensure(members, "background").catch(() => {});
  }, [profiles, members]);
  return (
    <div className={styles.content}>
      <div className={`${styles.name} text-label-sm`}>{name}</div>
      <ul className={styles.members} aria-label={`${name} agents`}>
        {members.map((pubkey, index) => (
          <Member
            key={pubkey}
            pubkey={pubkey}
            notified={!unnotified?.includes(pubkey)}
            session={session}
            channelId={channelId}
            resolveName={resolveName}
            first={index === 0 ? first : undefined}
            onOpen={onOpen}
          />
        ))}
      </ul>
      {teamTarget && (
        <div className={peek.actions}>
          <IconButton
            size="sm"
            shape="round"
            variant="subtle"
            aria-label="View team"
            onClick={() => onOpen(teamTarget)}
            icon={
              <span className={peek.actionContent}>
                <UsersIcon size={16} />
                <span className={styles.actionText} aria-hidden="true">
                  Team
                </span>
              </span>
            }
          />
        </div>
      )}
    </div>
  );
}

/** A look at who a team's tag named, each opening that agent's profile. */
export function TeamPeek({
  trigger,
  hoverOnly = false,
  name,
  members,
  unnotified,
  session,
  channelId,
  teamTarget,
  onOpen,
  resolveName,
}: TeamPeekProps) {
  const [open, setOpen] = useState(false);
  const first = useRef<HTMLButtonElement>(null);
  const previewId = useId();
  const mountPointerSeq = useRef<number | null>(null);
  useLayoutEffect(() => {
    mountPointerSeq.current = getPointerTracker(document).seq;
  }, []);
  // The same agent named twice is one row.
  const unique = [...new Set(members)];
  const key = unique.join();
  const [held, setHeld] = useState({ key, members: unique });
  if (held.key !== key) setHeld({ key, members: unique });
  return (
    <PreviewCard
      trigger={
        hoverOnly
          ? trigger
          : cloneElement(
              trigger as ReactElement<{
                onClick?: () => void;
                "aria-haspopup"?: "dialog";
                "aria-expanded"?: boolean;
                "aria-controls"?: string | undefined;
              }>,
              {
                onClick: () => setOpen(true),
                "aria-haspopup": "dialog",
                "aria-expanded": open,
                "aria-controls": open ? previewId : undefined,
              },
            )
      }
      id={previewId}
      open={open}
      onOpenChange={(next, details) => {
        // A tag mounted under a resting pointer, such as by sending or by
        // opening a thread, waits for the pointer to really move.
        if (
          next &&
          details.reason === "trigger-hover" &&
          getPointerTracker(document).seq === mountPointerSeq.current
        ) {
          details.cancel();
          return;
        }
        setOpen(next);
      }}
      className={[peek.card, styles.card].join(" ")}
      aria-label={`${name} team preview`}
      actionRef={first}
    >
      <TeamPeekContent
        name={name}
        members={held.members}
        unnotified={unnotified}
        session={session}
        channelId={channelId}
        teamTarget={teamTarget}
        resolveName={resolveName}
        first={first}
        onOpen={(target) => {
          if (onOpen(target)) setOpen(false);
        }}
      />
    </PreviewCard>
  );
}
