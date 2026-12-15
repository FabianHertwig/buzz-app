import { useSyncExternalStore, type ReactNode } from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { currentVisibility, onlyOwnAgents } from "../../features/solo/labels";
import { avatarMedia } from "../../shared/avatar-source";
import {
  GlobeIcon,
  LockIcon,
  UsersIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { ContributionBoundary } from "../../features/conversation/ContributionBoundary";
import type { ChatIcon as ChatIconContribution } from "../../features/conversation/service";

type Props = { session: RelaySession; channel: ChannelSummary };

function SharedPrivate() {
  return (
    <span title="Private · Members only" className="relative inline-flex">
      <UsersIcon size={16} />
      <LockIcon
        size={11}
        className="absolute -right-1 -bottom-1 rounded-full bg-panel"
      />
    </span>
  );
}

function PersonalIcon({ session, channel }: Props) {
  const { identities } = useSyncExternalStore(
    session.agentChoices.subscribe,
    session.agentChoices.snapshot,
    session.agentChoices.snapshot,
  );
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const others = channel.members?.filter((key) => key !== session.viewer);
  if (
    channel.channelType === "stream" &&
    channel.members?.length &&
    !onlyOwnAgents(channel, session)
  )
    return <SharedPrivate />;
  if (
    !session.viewer ||
    !others?.length ||
    !channel.members?.includes(session.viewer)
  )
    return (
      <span title="Private">
        <LockIcon size={16} />
      </span>
    );
  const agents = others.map((key) =>
    identities.find((agent) => agent.pubkey === key),
  );
  if (agents.some((agent) => !agent)) return <SharedPrivate />;
  return (
    <span
      className="relative inline-flex size-5"
      title={`Private chat with ${agents.map((a) => a?.name).join(", ")}`}
    >
      {agents.slice(0, 2).map(
        (agent, i) =>
          agent && (
            <span
              key={agent.pubkey}
              className={
                agents.length === 1
                  ? "size-full"
                  : i === 0
                    ? "absolute top-0 left-0 size-4"
                    : "absolute right-0 bottom-0 size-4"
              }
            >
              <Avatar
                size="fill"
                shape="squircle"
                alt=""
                fallback={agent.name}
                src={avatarMedia(
                  profiles.get(agent.pubkey)?.picture || agent.avatar,
                  session.media,
                )}
              />
            </span>
          ),
      )}
    </span>
  );
}

export function ChatRowIcon({
  session,
  channel,
  showParticipants = channel.channelType === "solo",
  provider: Provider,
  fallback,
}: Props & {
  showParticipants?: boolean;
  provider?: ChatIconContribution["component"] | undefined;
  fallback: ReactNode;
}) {
  const chat =
    !channel.huddle &&
    (channel.channelType === "solo" ||
      channel.channelType === "forum" ||
      channel.channelType === "stream");
  const visibility = currentVisibility(channel);
  const icon =
    !chat || !visibility ? (
      fallback
    ) : visibility === "public" ? (
      <span title="Public · Everyone in this community can read">
        <GlobeIcon size={16} />
      </span>
    ) : showParticipants ? (
      <PersonalIcon session={session} channel={channel} />
    ) : (
      <SharedPrivate />
    );
  return Provider && channel.channelType === "solo" ? (
    <ContributionBoundary fallback={icon}>
      <Provider session={session} channelId={channel.id} fallback={icon} />
    </ContributionBoundary>
  ) : (
    icon
  );
}
