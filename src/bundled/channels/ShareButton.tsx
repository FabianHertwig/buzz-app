import type { ChannelSummary } from "../../features/relay/contracts";
import { GlobeIcon, LockIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";

export function shareableChat(channel: ChannelSummary) {
  return (
    (channel.channelType === "solo" ||
      channel.channelType === "stream" ||
      channel.channelType === "forum") &&
    channel.visibility &&
    !channel.huddle &&
    !channel.cached &&
    !channel.metadataCached &&
    !channel.pending &&
    !channel.archived &&
    !channel.readOnly
  );
}

export function ShareButton({
  channel,
  open,
}: {
  channel: ChannelSummary;
  open(trigger: HTMLButtonElement): void;
}) {
  if (!shareableChat(channel)) return null;
  const isPublic = channel.visibility === "public";
  const title = isPublic
    ? "Public chat. Everyone in this community can read it."
    : "Private chat. Only members can read it.";
  return (
    <Button
      size="sm"
      variant="outline-subtle"
      title={title}
      aria-label={`${title} Share`}
      aria-haspopup="dialog"
      onClick={(event) => open(event.currentTarget)}
    >
      {isPublic ? <GlobeIcon size={16} /> : <LockIcon size={16} />}
      {isPublic ? "Public · Share" : "Share"}
    </Button>
  );
}
