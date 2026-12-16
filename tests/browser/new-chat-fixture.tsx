// A neutral plugin consumer of the public host components.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { BundledPlugin } from "../../src/plugins/manager";
import type { PageProps } from "../../src/features/pages/service";

export const newChatFixture: BundledPlugin = {
  manifest: { id: "fixture.new-chat", name: "New chat fixture", apiVersion: 1 },
  module: {
    inject: ["pages", "conversation", "relay"],
    apply(ctx) {
      if (!new URL(location.href).searchParams.has("new-chat-fixture")) return;
      function Page({ navigation }: PageProps) {
        const connection = useSyncExternalStore(
          ctx.relay.subscribe,
          ctx.relay.snapshot,
        );
        const [id, setId] = useState<string>();
        const list = useSyncExternalStore(
          connection.session.channels.subscribeList,
          connection.session.channels.list,
        );
        useEffect(() => {
          navigation?.complete({ status: "opened" });
        }, [navigation]);
        const NewChat = ctx.conversation.ui.NewChat;
        const Workspace = ctx.conversation.ui.Workspace;
        const chat = list.channels.find(
          (row) =>
            row.id === id &&
            !row.pending &&
            row.members?.includes(connection.viewer ?? ""),
        );
        if (id && chat && Workspace && connection.scope)
          return (
            <div data-fixture-chat>
              <Workspace
                id="fixture-new-chat"
                session={connection.session}
                scope={connection.scope}
                target={{ channelId: id }}
                label={chat.name}
              />
            </div>
          );
        if (id) return <p role="status">Waiting for chat</p>;
        return navigation && NewChat ? (
          <NewChat
            visit={navigation}
            onCreated={({ channelId }) => setId(channelId)}
          />
        ) : null;
      }
      ctx.pages.register({
        id: "new-chat",
        title: "New chat fixture",
        primary: true,
        layout: "workspace",
        handlesNavigation: true,
        component: Page,
      });
    },
  },
};
