import { useSyncExternalStore } from "react";
import { ChannelMentionChip } from "../../shared/design-system/ui/ChannelMentionChip";
import { channelMentionSupported } from "../relay/channel-mention";
import type { RelaySession } from "../relay/session";
import type { ComposerSession } from "./composer-session";

const noop = () => () => {};

/** The same neutral mention pill in messages, previews and the design viewer. */
export function ChannelMention({
  session,
  channelId,
  messageId,
}: {
  session?: RelaySession | ComposerSession | undefined;
  channelId?: string | undefined;
  messageId?: string | undefined;
}) {
  const channel = useSyncExternalStore(
    session?.channels.subscribeList ?? noop,
    () =>
      session?.channels.list().channels.find((item) => item.id === channelId),
    () => undefined,
  );
  const unread = session && "unread" in session ? session.unread : undefined;
  const addressed = useSyncExternalStore(
    (listener) => {
      if (!channelId || !messageId || !unread) return noop();
      const stop = unread.subscribe(
        { kind: "message", channelId, messageId },
        listener,
      );
      // Durable recipient evidence can arrive without changing live counts.
      const stopInbox = unread.subscribeInbox(listener);
      // A read message has zero counts in both states, so its unread snapshot
      // alone cannot announce a mute or viewer-classification change.
      const sidebar =
        session && "sidebarPreferences" in session
          ? session.sidebarPreferences
          : undefined;
      const stopMute = sidebar?.subscribe(listener);
      const stopProfile = session?.profiles.subscribe(listener);
      return () => {
        stop();
        stopInbox();
        stopMute?.();
        stopProfile?.();
      };
    },
    () => {
      if (!channelId || !messageId || !unread) return false;
      return unread.mentionAddressed(channelId, messageId);
    },
    () => false,
  );
  if (channel && !channelMentionSupported(channel.channelType))
    return <>@everyone</>;
  return (
    <ChannelMentionChip
      label="@everyone"
      title="Alerted the people in this channel"
      self={addressed}
    />
  );
}
