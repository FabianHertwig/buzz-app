import { useEffect, type ComponentProps } from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { useHeaderChannel } from "../../features/relay/listed-channel";
import { ClockIcon, LockIcon } from "../../shared/design-system/icons/index";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { SoloChatTitle } from "../../features/solo/SoloChatTitle";
import { ChannelMemberAvatars } from "./ChannelMemberAvatars";
import { archiveDeadline } from "./archive-countdown";
import { useArchiveCountdown } from "./useArchiveCountdown";
import styles from "./ChannelHeaderIdentity.module.css";

type AccessChannel = Pick<
  ChannelSummary,
  "channelType" | "viewerRole" | "readOnly" | "joinRole"
>;

const soloReadOnlyAccess = Object.freeze({
  title: "Chat access",
  label: (name: string) => `Chat access for ${name}`,
});
const soloAccess = Object.freeze({
  title: "Share access",
  label: (name: string) => `Share access to ${name}`,
});
const readOnlyAccess = Object.freeze({
  title: "Channel access",
  label: (name: string) => `Channel access for ${name}`,
});
const manageAccess = Object.freeze({
  title: "Manage members",
  label: (name: string) => `Manage members of ${name}`,
});

/** What the viewer can do in a conversation's access dialog: its title, and
 * the name of a control that opens it. Returns one of four shared, frozen
 * objects so a list subscription can select it without re-rendering. */
export function memberAccess(channel: AccessChannel | undefined) {
  const solo = channel?.channelType === "solo";
  const readOnly =
    channel?.viewerRole === "guest" ||
    (channel?.readOnly && channel.joinRole === "guest");
  if (solo && readOnly) return soloReadOnlyAccess;
  if (solo) return soloAccess;
  if (readOnly) return readOnlyAccess;
  return manageAccess;
}

/** One artwork/name target opens the conversation's existing access dialog. */
export function ChannelHeaderIdentity({
  session,
  channelId,
  name,
  detail,
  access,
  private: isPrivate,
  ...props
}: Omit<
  ComponentProps<typeof SurfaceButton>,
  "children" | "className" | "aria-label" | "title" | "aria-haspopup"
> & {
  session: RelaySession;
  channelId: string;
  name: string;
  /** Extra context, such as a Solo chat's owner, for the name and hint. */
  detail?: string | undefined;
  /** From `memberAccess`, so the name matches the dialog it opens. */
  access: ReturnType<typeof memberAccess>;
  /** Shows the lock the sidebar shows for a private channel. */
  private?: boolean | undefined;
}) {
  // A temporary conversation always shows a clock after its name, and its
  // hint says how long is left. The deadline follows live activity.
  const archives = useArchiveCountdown(
    useHeaderChannel(
      session.channels,
      channelId,
      (channel) => (channel ? archiveDeadline(channel) : undefined),
      true,
    ),
    Number.POSITIVE_INFINITY,
  );
  // The deadline counts from activity, which the sidebar may not be reading:
  // the conversation can be hidden from it, or every card sorted A–Z.
  const temporary = useHeaderChannel(
    session.channels,
    channelId,
    (channel) => channel?.ttlSeconds !== undefined && !channel.archived,
  );
  const channels = session.channels;
  useEffect(() => {
    if (temporary) return channels.demandActivity?.();
  }, [temporary, channels]);
  const hint = detail ?? access.title;
  return (
    <SurfaceButton
      {...props}
      aria-label={`${access.label(name)}${detail ? `, ${detail}` : ""}${archives ? `. ${archives}` : ""}`}
      title={archives ? `${hint} · ${archives}` : hint}
      aria-haspopup="dialog"
      className={styles.identity}
    >
      <span className={styles.avatars} aria-hidden="true">
        <ChannelMemberAvatars
          key={channelId}
          session={session}
          channelId={channelId}
        />
      </span>
      <span className={styles.label}>
        {isPrivate && <LockIcon size="1rem" aria-hidden="true" />}
        <span className={`${styles.name} text-body-sm`}>
          {access === soloAccess || access === soloReadOnlyAccess ? (
            <SoloChatTitle
              key={channelId}
              channelId={channelId}
              title={name}
              details={session.channelDetails}
            />
          ) : (
            name
          )}
        </span>
        {archives && (
          <span className={styles.archives} data-channel-temporary="">
            <ClockIcon size={16} />
          </span>
        )}
      </span>
    </SurfaceButton>
  );
}
