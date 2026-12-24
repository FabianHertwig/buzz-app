import { useState } from "react";
import { conversationKindOf } from "../../features/conversation/conversation-kind";
import type { ChannelSummary } from "../../features/relay/contracts";
import {
  setThreadTitlePresentation,
  useThreadTitlePresentation,
} from "../../features/messages/thread-title-preference";
import {
  MenuGroupLabel,
  MenuNote,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
} from "../../shared/design-system/ui/Menu";

/** Shared local per-channel choice for thread titles and verified agent relays. */
export function ThreadTitlePresentationMenuItems({
  scope,
  channel,
  separator = false,
}: {
  scope: string;
  channel: ChannelSummary;
  separator?: boolean;
}) {
  const presentation = useThreadTitlePresentation(
    scope,
    channel.id,
    conversationKindOf(channel.channelType),
  );
  const [preferenceError, setPreferenceError] = useState(false);
  return (
    <>
      {separator && <MenuSeparator />}
      <MenuRadioGroup
        value={presentation}
        onValueChange={(value) => {
          setPreferenceError(
            !setThreadTitlePresentation(
              scope,
              channel.id,
              value === "gutter" ? "gutter" : "rows",
            ),
          );
        }}
      >
        <MenuGroupLabel>Minimized messages</MenuGroupLabel>
        <MenuRadioItem value="rows">Compact rows</MenuRadioItem>
        <MenuRadioItem value="gutter">Gutter marks</MenuRadioItem>
      </MenuRadioGroup>
      {preferenceError && (
        <MenuNote role="alert">
          Couldn’t save this choice on this device. Try again.
        </MenuNote>
      )}
    </>
  );
}
