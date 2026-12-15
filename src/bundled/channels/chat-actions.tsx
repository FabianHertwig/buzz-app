import type { PluginModule } from "../../plugins/api";
import { splitPartition } from "../../features/relay/partition";
import { channelAt } from "../../features/relay/list-index";
import { FLAT_CHAT_LABEL } from "../../features/solo/labels";
import {
  canConvertToChannel,
  ConvertToChannel,
} from "../../features/solo/ConvertToChannel";
import { ChatInvite } from "./ChatInvite";
import { ShareCopy } from "./ShareCopy";

export function registerChatActions(ctx: Parameters<PluginModule["apply"]>[0]) {
  const { relay, conversation, navigation } = ctx;
  ctx.agents.addInstructions({
    id: "shared-chats",
    text: "When asked to bring another agent into a Solo chat, use agent_read to verify it belongs to your owner. Check member_list first. Only use member_add for your owner’s agent, never a person. Mention it after membership is confirmed.",
  });
  conversation.registerTool({
    id: "chat-invite",
    title: "Add people you mention",
    order: -10,
    component: (props) => (
      <ChatInvite
        key={props.scope + props.channelId}
        {...props}
        relay={relay}
      />
    ),
  });
  conversation.registerMessageAction({
    id: "share-copy",
    title: "Share a copy",
    group: "share",
    matches: (message, session) =>
      !!(
        message.content?.trim() &&
        !message.membership &&
        !message.diff &&
        !message.huddle &&
        !message.pluginRequest &&
        session.viewer &&
        session.channelWrites.available &&
        session.channelCreation.available
      ),
    component: ({ message, session, close }) => (
      <ShareCopy
        session={session}
        content={message.content}
        close={close}
        navigator={navigation}
        current={() =>
          relay.snapshot().session === session &&
          relay.snapshot().status === "ready"
        }
      />
    ),
  });
  conversation.registerMessageAction({
    id: "reply-in-thread",
    title: "Reply in thread",
    group: "share",
    matches: (message, session) => {
      if (message.threadRootId) return false;
      const channel = channelAt(
        session.channels.list().channels,
        message.channelId,
      );
      return (
        channel?.channelType === "solo" &&
        !channel.pending &&
        canConvertToChannel(session, channel)
      );
    },
    component: ({ message, session, close }) => (
      <ConvertToChannel
        session={session}
        id={message.channelId}
        close={close}
        signal={navigation.snapshot().attempt.signal}
        reply
        onConverted={() => {
          const scope = splitPartition(session.scope);
          if (scope && relay.snapshot().session === session)
            void navigation.open({
              version: 1,
              kind: "conversation",
              scope,
              channelId: message.channelId,
              messageId: message.id,
              threadRootId: message.id,
            });
        }}
      />
    ),
  });
  conversation.registerComposerDefault({
    id: "chat-agent",
    recipient(id, session) {
      const channel = channelAt(session.channels.list().channels, id);
      if (
        !channel?.labels?.includes(FLAT_CHAT_LABEL) ||
        channel.visibility !== "private" ||
        channel.cached ||
        channel.metadataCached ||
        !session.viewer ||
        !channel.members?.includes(session.viewer)
      )
        return;
      const agents = session.agentChoices.snapshot().selectable;
      const others = channel.members.filter((key) => key !== session.viewer);
      if (others.every((key) => agents.some((agent) => agent.pubkey === key)))
        return others[0];
    },
    subscribe(listener) {
      const session = relay.snapshot().session;
      const stop = session.channels.subscribeList(listener, { traffic: false });
      const stopAgents = session.agentChoices.subscribe(listener);
      return () => {
        stop();
        stopAgents();
      };
    },
  });
}
