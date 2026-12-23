import {
  plainText,
  shortText,
  type PlainTextOptions,
} from "../markdown/plain-text";
import { flattenWithTeamNames } from "../messages/team-chips";
import { workflowLabel } from "../relay/workflow-attribution";
import type { ChannelSummary, Profile } from "../relay/contracts";
import type { IncomingMessage } from "../relay/incoming";
import type { AgentLibrary } from "../agents/library";
import type { NotificationCategory } from "./preferences";

export type NotificationText = Readonly<{ title: string; body: string }>;

/** Bounded CommonMark text, not rendered HTML or a fetch of linked/attached content. */
export function messagePreview(
  content: string,
  options: PlainTextOptions = {},
): string {
  return plainText(content, options) || "New message";
}

/** Plugin text gets the same flattening and bounds; missing text keeps the category fallback. */
export function pluginNotificationText(
  input: Readonly<{ title?: string; body?: string }>,
  label: string,
): NotificationText {
  return Object.freeze({
    title: shortText(input.title ?? "", 128) || "Buzz",
    body: plainText(input.body ?? "") || `New ${label.toLowerCase()}`,
  });
}

/** Names are optional cached enrichment; notifications never wait for profile reads. */
export function messageNotificationText(
  message: IncomingMessage,
  category: NotificationCategory,
  channel: ChannelSummary | undefined,
  profile: Profile | undefined,
  resolvedName?: string | undefined,
  /** Who a tagged team's members are; a team is named only with all of them. */
  profiles?: ReadonlyMap<string, Profile>,
  agents?: AgentLibrary["identities"],
): NotificationText {
  const name =
    shortText(resolvedName ?? profile?.name ?? "", 64) ||
    (message.workflowOwnerId ?? message.authorId).slice(0, 10);
  const sender = message.workflowOwnerId ? workflowLabel(name) : name;
  const destination =
    channel?.channelType === "dm"
      ? "a direct message"
      : `#${shortText(channel?.name ?? "", 64) || message.channelId.slice(0, 8)}`;
  const title =
    category === "mention"
      ? `${sender} mentioned you in ${destination}`
      : category === "direct"
        ? `${sender} sent you a direct message`
        : `${sender} replied in ${destination}`;
  // Cut only once a team's name is in place of its members'.
  const body = message.teams
    ? shortText(
        flattenWithTeamNames(
          { ...message.teams, content: message.previewContent },
          profiles,
          agents,
          (content) => messagePreview(content, { limit: Infinity }),
        ),
        200,
      )
    : messagePreview(message.previewContent);
  return Object.freeze({ title, body });
}
