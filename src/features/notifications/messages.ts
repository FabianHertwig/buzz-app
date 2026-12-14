import { viewerMember } from "../relay/membership";
import {
  REPLY_CORRELATION_MS,
  type LocalAgentSource,
} from "../agents/local-activity";
import type { Communities } from "../communities/service";
import { communityDestination } from "../communities/destination";
import type { OpenTarget } from "../navigation/targets";
import type { IncomingListener } from "../relay/incoming";
import { relayPartition } from "../relay/partition";
import type { RelaySession } from "../relay/session";
import type { NotificationsService } from "./service";
import { OWN_AGENT_MESSAGES } from "./preferences";
import { messageNotificationText } from "./content";

const labels = {
  mention: "Mentions",
  direct: "Direct messages",
  thread: "Thread replies",
};
/** A local Solo run owns its completion feedback; its reply is not a mention alert. */
export function localSoloAgentReply(
  activity: LocalAgentSource | undefined,
  message: {
    channelId: string;
    messageId: string;
    authorId: string;
    workflowOwnerId?: string | undefined;
    createdAt: number;
  },
  scope?: string,
): "reply" | "pending" | undefined {
  const author = message.workflowOwnerId ?? message.authorId;
  const candidates =
    activity
      ?.work()
      .filter(
        (item) =>
          item.soloChat &&
          (!scope || item.scope === scope) &&
          item.channelId === message.channelId &&
          item.agent === author,
      ) ?? [];
  const now = Date.now();
  if (
    candidates.some((item) =>
      item.replyMessages?.some(
        (reply) =>
          reply.id === message.messageId &&
          now - reply.acknowledgedAt <= REPLY_CORRELATION_MS,
      ),
    )
  )
    return "reply";
  if (candidates.some((item) => item.publishing)) return "pending";
}
export type MessageSender = "person" | "own-agent" | "other-agent";
/** Who sent a message, for its alert. "Agent" is the profile's `isAgent`; an
 * agent is the viewer's when its signed profile's verified owner is the
 * viewer. A claimed but not yet verified owner waits for verification. An
 * author whose profile is not held is read once, and the alert waits for that
 * read; an author still unknown after it is a person, so a person is never
 * silenced. */
export function messageSender(
  profiles: Pick<RelaySession["profiles"], "snapshot" | "ensure" | "owner">,
  author: string,
  viewer: string,
  /** The read finished without a profile, so nothing else reports it. */
  settled: () => void,
) {
  let read: "none" | "reading" | "done" = "none";
  return (): MessageSender | "wait" => {
    const profile = profiles.snapshot().get(author);
    if (profile) {
      if (!profile.isAgent) return "person";
      if (profiles.owner?.(author) === viewer) return "own-agent";
      return profile.ownerPubkey === viewer ? "wait" : "other-agent";
    }
    if (read === "none") {
      read = "reading";
      const done = () => {
        read = "done";
        settled();
      };
      profiles.ensure([author], "background").then(done, done);
    }
    return read === "done" ? "person" : "wait";
  };
}
/** No new subscriptions: this first adapter covers only the selected community. */
export function notificationAuthorized(
  communities: Communities,
  target: OpenTarget,
) {
  if (!("scope" in target) || !target.scope) return true;
  const client = communities.snapshot();
  const scope = target.scope;
  if (
    client.viewer !== scope.viewer ||
    !client.memberships.some(
      (item) => communityDestination(item.id).url === scope.communityOrigin,
    )
  )
    return false;
  if (target.kind !== "conversation") return true;
  const relay = communities.relay.snapshot();
  return (
    !!client.selected &&
    communityDestination(client.selected).url === scope.communityOrigin &&
    relay.status === "ready" &&
    relay.viewer === scope.viewer &&
    relay.session.channels
      .list()
      .channels.some(
        (channel) =>
          channel.id === target.channelId &&
          !channel.huddle &&
          !channel.metadataPending &&
          viewerMember(channel, scope.viewer),
      )
  );
}

export function bindMessageNotifications(
  notifications: NotificationsService,
  communities: Communities,
  localActivity?: LocalAgentSource,
) {
  let closed = false;
  let session: RelaySession | undefined;
  let identity = "";
  let generation = 0;
  let stopIncoming = () => {};
  let stopAccess = () => {};
  let stopSync = () => {};
  let stopPreferences = () => {};
  let stopActivity = () => {};
  const update = () => {
    const client = communities.snapshot();
    void notifications.selectViewer(client.viewer);
    const relay = communities.relay.snapshot();
    const origin = client.selected
      ? communityDestination(client.selected).url
      : undefined;
    const next = `${client.viewer ?? ""}:${origin ?? ""}:${relay.status}`;
    if (session === relay.session && identity === next) return;
    generation++;
    stopIncoming();
    stopAccess();
    stopSync();
    stopPreferences();
    stopActivity();
    notifications.revalidate();
    notifications.revalidateDockBadge();
    session = relay.session;
    identity = next;
    if (
      closed ||
      relay.status !== "ready" ||
      !origin ||
      !client.viewer ||
      relay.viewer !== client.viewer
    )
      return;
    const viewer = client.viewer;
    const owned = relay.session;
    const current = generation;
    const valid = () =>
      !closed &&
      generation === current &&
      communities.relay.snapshot().session === owned;
    const receive: IncomingListener = (messages) => {
      for (const message of messages) {
        if (!valid()) return;
        const age = Date.now() - message.createdAt * 1000;
        // Coordination between agents never alerts people.
        if (age < -30000 || age > 120000 || message.audience) continue;
        const attention = owned.unread.attention(
          message.channelId,
          message.messageId,
        );
        // A reply whose conversation lookup is pending may become thread
        // attention; admission waits until the lookup decides it.
        const category =
          attention.category ?? (attention.pending ? "thread" : undefined);
        const soloReply =
          category === "mention"
            ? localSoloAgentReply(
                localActivity,
                message,
                relayPartition(origin, viewer),
              )
            : undefined;
        if (
          !category ||
          (attention.status !== "eligible" && !attention.pending) ||
          soloReply === "reply"
        )
          continue;
        // Workflow output is the community's, not an agent's.
        const sender = message.workflowOwnerId
          ? () => "person" as const
          : messageSender(owned.profiles, message.authorId, viewer, () =>
              notifications.revalidate(),
            );
        void notifications.admit(
          category,
          labels[category],
          {
            sourceKey: message.messageId,
            target: {
              version: 1,
              kind: "conversation",
              scope: { viewer, communityOrigin: origin },
              channelId: message.channelId,
              messageId: message.messageId,
              // A reply opens its thread, which a page may claim as it may a
              // link to it; one whose root is still unknown is placed when it
              // opens. A top-level message opens in the timeline, even before
              // the conversation's rows are fresh.
              ...(attention.rootId
                ? {
                    threadRootId: attention.rootId,
                    messageLink: "thread" as const,
                  }
                : attention.reply
                  ? {}
                  : { context: "channel" as const }),
            },
          },
          valid,
          () => {
            if (!valid() || Date.now() - message.createdAt * 1000 > 120000)
              return false;
            if (category === "mention") {
              const current = localSoloAgentReply(
                localActivity,
                message,
                relayPartition(origin, viewer),
              );
              if (current === "reply") return false;
              if (current === "pending") return "wait";
            }
            // Other people's agents never alert; the viewer's own agents
            // alert unless "Messages from your agents" is off.
            const from = sender();
            if (from === "wait") return "wait";
            if (
              from === "other-agent" ||
              (from === "own-agent" &&
                notifications.snapshot().preferences.categories[
                  OWN_AGENT_MESSAGES
                ] === false)
            )
              return false;
            const attention = owned.unread.attention(
              message.channelId,
              message.messageId,
            );
            const sync = owned.unread.sync();
            // Explicit mentions bypass channel mute, as in the legacy policy —
            // including p-tagged messages in DM channels, whose category is
            // "direct". Unknown preferences must not briefly release ordinary
            // alerts at startup; a display-only saved copy cannot cancel them.
            if (!attention.mentioned) {
              const preferences = owned.sidebarPreferences.snapshot();
              if (
                !preferences.cached &&
                preferences.data?.muted.includes(message.channelId)
              )
                return false;
              if (
                preferences.status !== "ready" &&
                preferences.status !== "unsupported"
              )
                return "wait";
            }
            const whileViewing =
              notifications.snapshot().preferences.notifyWhileViewing;
            if (
              attention.status === "ineligible" ||
              (!attention.pending && attention.category !== category) ||
              (!whileViewing && attention.viewing)
            )
              return false;
            if (
              sync.status === "loading" ||
              sync.status === "error" ||
              (sync.capability !== "unsupported" &&
                sync.completeness === "unknown") ||
              attention.status === "unknown"
            )
              return "wait";
            // The open view's reading dwell can mark the row read before
            // presentation settles. With Notify while viewing, that read must
            // not cancel the alert; a read row no longer in view stays quiet.
            return attention.unread || (whileViewing && attention.viewing);
          },
          () =>
            messageNotificationText(
              message,
              category,
              owned.channels
                .list()
                .channels.find((item) => item.id === message.channelId),
              owned.profiles
                .snapshot()
                .get(message.workflowOwnerId ?? message.authorId),
              owned.names.resolve(
                message.workflowOwnerId ?? message.authorId,
                undefined,
                owned.channels
                  .list()
                  .channels.find((item) => item.id === message.channelId)
                  ?.members ?? [],
              ),
            ),
        );
      }
    };
    stopIncoming = owned.subscribeIncoming(receive);
    // Only reconsider retained live candidates; readiness is not an event source.
    stopSync = owned.unread.subscribeSync(() => notifications.revalidate());
    stopActivity =
      localActivity?.subscribeWork(() => notifications.revalidate()) ??
      (() => {});
    const preferencesChanged = () => {
      notifications.revalidate();
      if (owned.sidebarPreferences.snapshot().status === "idle")
        void owned.sidebarPreferences.ensure();
    };
    const stopSidebar = owned.sidebarPreferences.subscribe(preferencesChanged);
    // A sender's profile or verified owner arriving releases or drops the
    // alerts waiting on it.
    const stopProfiles = owned.profiles.subscribe(() =>
      notifications.revalidate(),
    );
    stopPreferences = () => {
      stopSidebar();
      stopProfiles();
    };
    preferencesChanged();
    // App-global ownership: Channels may not be mounted. Start its shared
    // observation only after discovery, so an empty startup roster cannot
    // consume the unread owner's one-shot evidence repair.
    const accessChanged = () => {
      notifications.revalidate();
      notifications.revalidateDockBadge();
      if (
        owned.channels.list().status === "ready" &&
        owned.unread.sync().capability !== "unsupported"
      )
        void owned.unread.ensure();
    };
    stopAccess = owned.channels.subscribeList(accessChanged);
    accessChanged();
  };
  const stop = communities.relay.subscribe(update);
  const stopCommunities = communities.subscribe(update);
  update();
  return () => {
    closed = true;
    generation++;
    stop();
    stopCommunities();
    stopIncoming();
    stopAccess();
    stopSync();
    stopPreferences();
    stopActivity();
  };
}
