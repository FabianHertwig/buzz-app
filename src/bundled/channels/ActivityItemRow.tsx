import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import { workflowLabel } from "../../features/relay/workflow-attribution";
import { useChannelIdentityNames } from "../../features/identity-names/react";
import { selectProfiles } from "../../features/relay/profile-selection";
import type { RelaySession } from "../../features/relay/session";
import { plainText } from "../../features/markdown/plain-text";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  EnvelopeOpenIcon,
  LightningIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/Avatar";
import { Avatar as WorkflowAvatar } from "../../shared/design-system/ui/Avatar";
import { avatarMedia } from "../../shared/avatar-source";
import { shortRelativeTimestamp } from "../../shared/relative-timestamp";
import activityStyles from "../../features/agents/ActivityRows.module.css";
import styles from "./Channels.module.css";

/** Who a row is from, as Activity shows them: their name in this channel and
 * their face (a squircle for agents, a bolt for a workflow). */
export function useActivityAuthor(
  session: RelaySession,
  channelId: string,
  authorId: string,
  workflowOwnerId: string | undefined,
  agents: readonly string[],
) {
  const displayId = workflowOwnerId ?? authorId;
  const selection = useMemo(
    () => selectProfiles(session.profiles, [displayId]),
    [session.profiles, displayId],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  const profile = profiles.get(displayId);
  const resolveName = useChannelIdentityNames(session, channelId);
  const resolved = resolveName(
    displayId,
    profile?.name ?? displayId.slice(0, 10),
  );
  const name = workflowOwnerId ? workflowLabel(resolved) : resolved;
  const isAgent =
    agents.includes(authorId) ||
    !!profile?.isAgent ||
    session.agentChoices
      .snapshot()
      .identities.some(({ pubkey }) => pubkey === authorId);
  const avatar = workflowOwnerId ? (
    <WorkflowAvatar
      alt="Workflow"
      fallback="Workflow"
      fallbackContent={<LightningIcon size={20} />}
      shape="squircle"
    />
  ) : (
    <Avatar
      name={name}
      src={avatarMedia(profile?.picture, session.media)}
      shape={isAgent ? "squircle" : "circle"}
      className={activityStyles.activityAvatar ?? ""}
    />
  );
  return { name, avatar };
}

/** One row in a list of a conversation's activity: a face, the name and time
 * on one line, then the message as plain text in up to two lines. Unread rows
 * end in a dot that turns into Mark as read. */
export function ActivityItemRow({
  avatar,
  name,
  time,
  text,
  unread,
  selected = false,
  openLabel,
  noun,
  onOpen,
  read,
}: {
  avatar: ReactNode;
  name: string;
  /** Unix seconds. */
  time: number;
  /** Message source: Markdown, links and mentions show as plain text. */
  text: string;
  unread: boolean;
  selected?: boolean;
  openLabel: string;
  noun: string;
  onOpen(): void;
  /** Mark as read, offered on unread rows. */
  read?: (() => Promise<unknown>) | undefined;
}) {
  const preview = plainText(text) || text;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const markRead = async () => {
    if (pending || !read) return;
    setPending(true);
    setError(false);
    try {
      await read();
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  };
  const action = unread && read;
  // The error sits outside the row, so Mark as read stays centered on the dot.
  return (
    <>
      <div
        className={`${activityStyles.activityItem} ${unread ? activityStyles.activityItemUnread : activityStyles.activityItemRead}`}
      >
        <NavigationItem
          type="button"
          aria-label={`${openLabel}: ${preview}`}
          selected={selected}
          onClick={onOpen}
          icon={avatar}
          label={
            <span className={activityStyles.activityItemBody}>
              <span className={activityStyles.activityItemHeading}>
                <strong>{name}</strong>
                <span className={activityStyles.activityTimestamp}>
                  {shortRelativeTimestamp(time)}
                </span>
              </span>
              <span className={styles.activityItemPreview}>{preview}</span>
            </span>
          }
          trailing={
            unread && (
              <span
                className={activityStyles.activityUnreadDot}
                aria-hidden="true"
                data-activity-unread=""
              />
            )
          }
        />
        {action && (
          <span className={activityStyles.activityItemAction}>
            <IconButton
              size="toolbar"
              icon={<EnvelopeOpenIcon />}
              aria-label={`Mark ${noun} from ${name} as read`}
              title="Mark as read"
              loading={pending}
              onClick={() => void markRead()}
            />
          </span>
        )}
      </div>
      {error && (
        <p className={styles.activityReadError} role="alert">
          Could not mark this {noun} as read. Try again.
        </p>
      )}
    </>
  );
}
