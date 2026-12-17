import { useEffect, useSyncExternalStore } from "react";
import type { RelaySession } from "../relay/session";
import { useListedChannel } from "../relay/listed-channel";
import { useAgentPortraitSource } from "./use-agent-portrait-source";
import { viewerMember } from "../relay/membership";
import { splitPartition } from "../relay/partition";
import { firstAgentReceipt } from "./first-creation";
import messageStyles from "../messages/Messages.module.css";
import { RobotIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import {
  MESSAGE_AVATAR,
  useMessageAvatarSize,
} from "../../shared/theme/message-density";
import {
  replaceView,
  subscribeView,
  viewRevision,
} from "../../shared/view-state";

export function useFirstAgentWelcome(
  scope: string,
  agent: string | undefined,
  channel: string | undefined,
) {
  const revision = useSyncExternalStore(
    (listener) =>
      agent
        ? subscribeView(scope, listener, firstAgentReceipt(agent))
        : () => {},
    () => (agent ? viewRevision(scope, firstAgentReceipt(agent)) : undefined),
  );
  let savedChannel: string | null | undefined;
  try {
    const receipt: unknown = JSON.parse(revision ?? "null");
    if (receipt && typeof receipt === "object" && "channel" in receipt) {
      if (receipt.channel === null || typeof receipt.channel === "string")
        savedChannel = receipt.channel;
    }
  } catch {
    // A malformed or unavailable receipt supplies no first-creation evidence.
  }
  useEffect(() => {
    if (agent && channel && savedChannel === null)
      replaceView(scope, firstAgentReceipt(agent), revision, { channel });
  }, [scope, agent, channel, revision, savedChannel]);
  return !!agent && !!channel && savedChannel === channel;
}

/** Keep the optional first-agent welcome in its original, verified DM. */
export function useFirstAgentIntroduction(
  session: RelaySession,
  scope: string,
  channelId: string | undefined,
) {
  const partition = scope === session.scope ? splitPartition(scope) : undefined;
  const agent = useListedChannel(
    channelId && partition && partition.viewer === session.viewer
      ? session.channels
      : undefined,
    channelId,
    (channel) => {
      if (
        channel?.channelType !== "dm" ||
        channel.cached ||
        channel.archived ||
        !session.viewer ||
        !viewerMember(channel, session.viewer) ||
        !channel.members?.includes(session.viewer)
      )
        return;
      const others = [...new Set(channel.members)].filter(
        (key) => key !== session.viewer,
      );
      return others.length === 1 ? others[0] : undefined;
    },
  );
  const welcome = useFirstAgentWelcome(
    scope,
    agent,
    agent ? channelId : undefined,
  );
  return welcome && agent && partition ? (
    <AgentIntroduction
      session={session}
      agent={agent}
      community={partition.communityOrigin}
    />
  ) : undefined;
}

function AgentIntroduction({
  session,
  agent,
  community,
}: {
  session: RelaySession;
  agent: string;
  community: string;
}) {
  const profile = useSyncExternalStore(session.profiles.subscribe, () =>
    session.profiles.snapshot().get(agent),
  );
  const identity = useSyncExternalStore(session.agentChoices.subscribe, () =>
    session.agentChoices
      .snapshot()
      .identities.find((choice) => choice.pubkey === agent),
  );
  return (
    <FirstAgentWelcome
      name={
        identity?.managedName || identity?.name || profile?.name || "Your agent"
      }
      picture={profile?.picture || identity?.avatar}
      community={community}
    />
  );
}

/** Local app content using incoming-message presentation, never a relay row. */
export function FirstAgentWelcome({
  name,
  picture,
  community,
}: {
  name: string;
  picture?: string | undefined;
  community?: string | undefined;
}) {
  const { src } = useAgentPortraitSource({ name, picture }, community);
  const avatarSize = useMessageAvatarSize();
  return (
    <article
      className={`${messageStyles.message} text-standard text-start`}
      data-layout="timeline"
      aria-label="Welcome to Buzz"
    >
      <span className={messageStyles.messageGutter} />
      <div className={messageStyles.messageBody}>
        <div className={messageStyles.messageContent}>
          <div className={messageStyles.messageAvatar}>
            <Avatar
              src={src}
              alt={`${name} avatar`}
              fallback={name}
              shape="squircle"
              size={MESSAGE_AVATAR[avatarSize]}
            />
          </div>
          <div className={messageStyles.byline}>
            <strong className={messageStyles.author}>
              <RobotIcon
                aria-hidden="true"
                className={messageStyles.authorAgentIcon}
              />
              {name}
            </strong>
          </div>
          <div className={messageStyles.messageBubble}>
            <div className={messageStyles.text}>
              <h3>Welcome to Buzz!</h3>
              <p>
                Since I’m your first agent, you can find our conversation in
                Direct messages. Pin your favorite agents to start a quick chat
                from anywhere.
              </p>
              <p>
                In addition to any instructions you’ve given me during setup, I
                can also answer questions about working in Buzz.
              </p>
              <p>Ask away, or tell me what you’d like to work on.</p>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}
