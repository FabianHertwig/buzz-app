import type { Context } from "@deepseek-ai/cordis";
import { createElement, type ComponentType } from "react";
import type { Browser, BrowserViewProps } from "./api";
import { BrowserHostView } from "./BrowserHostView";
import { createBrowserPlatform, type BrowserPlatform } from "./platform";
import { BrowserSessions } from "./sessions";
import { BrowserAccess, type BrowserRecipient } from "./control-access";

export class BrowserService implements Browser {
  readonly View: ComponentType<BrowserViewProps>;
  readonly control: Browser["control"];

  constructor(
    ctx: Context,
    private readonly platform: BrowserPlatform = createBrowserPlatform(),
  ) {
    const control = platform.control;
    const eligible = (recipient: BrowserRecipient) => {
      const connection = ctx.relay?.snapshot();
      if (
        connection?.status !== "ready" ||
        connection.cached ||
        connection.scope !== recipient.scope
      )
        return false;
      const session = connection.session;
      const channel = session.channels
        .list()
        .channels.find((item) => item.id === recipient.channel);
      const agent = ctx.agents
        ?.snapshot()
        .running.find((item) => item.key === recipient.agent);
      return (
        !!agent &&
        agent.place === "here" &&
        agent.owner === connection.viewer &&
        !!channel &&
        !channel.archived &&
        !channel.readOnly &&
        !channel.cached &&
        !!channel.members?.includes(agent.pubkey) &&
        !!session.agentChoices
          .snapshot()
          .selectable.some((item) => item.pubkey === agent.pubkey) &&
        ctx.agents.relay(agent.key)?.snapshot().scope === recipient.scope
      );
    };
    const oneConversation = (channel: string) => {
      const connection = ctx.relay?.snapshot();
      if (connection?.status !== "ready") return false;
      const type = connection.session.channels
        .list()
        .channels.find((item) => item.id === channel)?.channelType;
      return type === "dm" || type === "solo";
    };
    const access =
      control && new BrowserAccess(control, eligible, oneConversation);
    const sessions = new BrowserSessions(this.platform);
    const onControlEnded =
      access &&
      ((sessionId: string, revision?: number) =>
        access.ended(sessionId, revision));
    this.View = (props) =>
      createElement(BrowserHostView, {
        ...props,
        platform: this.platform,
        sessions,
        onControlEnded,
      });
    this.control =
      control && access
        ? Object.freeze({
            available: () => control.available(),
            eligible,
            forRecipient: (recipient: BrowserRecipient) =>
              access.forRecipient(recipient),
            reaches: (client, context, recipient) =>
              access.reaches(client, context, recipient),
            execute: (client, context, request) =>
              access.execute(client, context, request),
          })
        : undefined;
    ctx.provide("browser", this);
  }
  get available() {
    return this.platform.available;
  }
}
