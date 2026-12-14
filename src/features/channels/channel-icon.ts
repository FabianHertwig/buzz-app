import type { ChannelSummary } from "../relay/contracts";
import {
  ChatCircleIcon,
  HashIcon,
  LockIcon,
} from "../../shared/design-system/icons/index";
import { CHAT_LABEL } from "../chat/labels";

/** What names a channel and chooses how it is shown. */
export type ChannelLabel = Pick<
  ChannelSummary,
  "name" | "private" | "channelType"
>;

const channelSurfaces = [
  "categorical-purple",
  "categorical-blue",
  "categorical-green",
  "categorical-amber",
] as const;

/** A channel name keeps the same identity fill wherever it's drawn. */
export function channelAvatarSurface(name: string) {
  const initial = name.trim().replace(/^#+/, "").trim().toUpperCase();
  return (
    channelSurfaces[(initial.codePointAt(0) ?? 0) % channelSurfaces.length] ??
    "categorical-purple"
  );
}

/** Ordinary channel visibility chooses its icon, as the sidebar shows it;
 * callers retain non-channel type icons. */
export function channelIcon(
  channel:
    | {
        readonly private?: true | undefined;
        readonly channelType?: string | undefined;
        readonly labels?: readonly string[] | undefined;
      }
    | undefined,
) {
  if (
    channel?.channelType === "solo" ||
    channel?.channelType === "dm" ||
    channel?.labels?.includes(CHAT_LABEL)
  )
    return ChatCircleIcon;
  return channel?.private ? LockIcon : HashIcon;
}

/** What `channelIcon` shows, in words, for readers who can't see it. */
export function channelIconLabel(channel: Parameters<typeof channelIcon>[0]) {
  if (channel?.channelType === "solo" || channel?.labels?.includes(CHAT_LABEL))
    return "Chat";
  if (channel?.channelType === "dm") return "Direct message";
  return channel?.private ? "Private channel" : "Public channel";
}

/** The channel's name as plain text, `#`-prefixed only where its icon is a hash. */
export function channelText(channel: ChannelLabel) {
  return channelIcon(channel) === HashIcon ? `#${channel.name}` : channel.name;
}
