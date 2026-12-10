import { useSyncExternalStore } from "react";
import { viewerMember } from "../../features/relay/membership";
import type { ChannelSummary } from "../../features/relay/contracts";
import {
  clearView,
  readView,
  subscribeView,
  writeView,
} from "../../shared/view-state";

const welcomedKey = (agent: string) => `bestie-owner-welcome.v2:${agent}`;

/** The DM this device saw its provider greet the owner in with `agent`. */
export function welcomedChat(scope: string, agent: string) {
  const channel = readView<unknown>(scope, welcomedKey(agent), null);
  return typeof channel === "string" ? channel : undefined;
}

export function forgetWelcomedChat(scope: string, agent: string) {
  clearView(scope, welcomedKey(agent));
}

/** Whether the greeted DM was saved. */
export function rememberWelcomedChat(
  scope: string,
  agent: string,
  channel: string,
) {
  return writeView(scope, welcomedKey(agent), channel);
}

export function useWelcomedChat(
  scope: string | undefined,
  agent: string | undefined,
) {
  return useSyncExternalStore(
    (listener) =>
      scope && agent
        ? subscribeView(scope, listener, welcomedKey(agent))
        : () => {},
    () => (scope && agent ? welcomedChat(scope, agent) : undefined),
  );
}

/** The verified one-to-one DM with this Bestie, `preferred` while it is one,
 * else the most recent. The private Solo the Bestie's provider greeted the
 * owner in counts only as `preferred`, and only once `soloVerified`: this run
 * checked it against the provider's claim and the relay's roster. Other Solo
 * chats stay separate. */
export function bestieChat(
  channels: readonly ChannelSummary[],
  viewer: string | undefined,
  bestie: string | undefined,
  preferred?: string,
  soloVerified = false,
) {
  if (!viewer || !bestie) return;
  const exact = (channel: ChannelSummary) =>
    !channel.cached &&
    !channel.archived &&
    viewerMember(channel, viewer) &&
    onlyOther(channel.members, viewer) === bestie;
  const chats = channels.filter(
    (channel) => channel.channelType === "dm" && exact(channel),
  );
  return (
    chats.find((channel) => channel.id === preferred) ??
    channels.find(
      (channel) =>
        soloVerified &&
        channel.id === preferred &&
        channel.channelType === "solo" &&
        channel.private &&
        exact(channel),
    ) ??
    chats
      .sort(
        (a, b) =>
          recency(b) - recency(a) ||
          (b.createdAt ?? 0) - (a.createdAt ?? 0) ||
          a.id.localeCompare(b.id),
      )
      .at(0)
  );
}

const recency = (channel: ChannelSummary) =>
  channel.lastActivityAt ?? channel.createdAt ?? 0;

function onlyOther(members: readonly string[] | undefined, viewer: string) {
  if (!members) return;
  const others = [...new Set(members)].filter((key) => key !== viewer);
  return others.length === 1 ? others[0] : undefined;
}
