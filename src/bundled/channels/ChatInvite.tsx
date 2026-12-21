import { currentVisibility } from "../../features/solo/labels";
import { rememberPrivateHistory } from "../../features/solo/private-history";
import { useRef, useState, useSyncExternalStore } from "react";
import type { ComposerToolProps } from "../../features/conversation/contracts";
import { canShareSoloChat } from "../../features/channel-members/members";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import { useListedChannel } from "../../features/relay/listed-channel";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { useToastNotification } from "../../shared/design-system/ui/Toast";

export function ChatInvite({
  relay,
  scope,
  channelId,
  recipients,
  disabled,
}: ComposerToolProps & { relay: RelayData }) {
  const { session, status } = useRelayConnection(relay);
  const channel = useListedChannel(session.channels, channelId, (c) =>
    c?.channelType === "solo" ? c : undefined,
  );
  const { identities } = useSyncExternalStore(
    session.agentChoices.subscribe,
    session.agentChoices.snapshot,
    session.agentChoices.snapshot,
  );
  const [selected, select] = useState<string>();
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const notify = useToastNotification();
  if (
    status !== "ready" ||
    session.scope !== scope ||
    !channel?.members ||
    !currentVisibility(channel) ||
    !canShareSoloChat(session, channel)
  )
    return null;
  const outside = recipients.filter(
    (person) =>
      !channel.members?.includes(person.pubkey) &&
      !identities.some((agent) => agent.pubkey === person.pubkey),
  );
  const person = outside.find((p) => p.pubkey === selected);
  const add = async () => {
    if (!person || disabled || busy || session !== relay.snapshot().session)
      return;
    setBusy(true);
    try {
      await session.memberAdditions.add(channelId, person.pubkey);
      if (channel.visibility === "private")
        rememberPrivateHistory(scope, channel.id);
      notify(`${person.name} was added to this chat.`, "success");
    } catch (reason) {
      notify(
        reason instanceof Error ? reason.message : "Couldn’t add this person.",
        "error",
      );
    } finally {
      setBusy(false);
      select(undefined);
    }
  };
  return (
    <>
      {outside.slice(0, 3).map((p) => (
        <Button
          key={p.pubkey}
          size="xs"
          disabled={disabled || busy}
          onClick={() => select(p.pubkey)}
        >
          Add {p.name}
        </Button>
      ))}
      {person && (
        <AlertDialog
          title={`Add ${person.name} to “${channel.name}”?`}
          description={
            channel.visibility === "private"
              ? `${person.name} can post and read the full history, future messages and Canvas. After another person joins, this chat can’t be made public, even if they leave. To share one message, choose Share a copy.`
              : "Everyone in the community can already read this chat. Adding a member lets them post."
          }
          pending={busy}
          initialFocus={cancel}
          onClose={() => select(undefined)}
          actions={
            <>
              <Button
                ref={cancel}
                disabled={busy}
                onClick={() => select(undefined)}
              >
                Cancel
              </Button>
              <Button
                variant="prominent"
                disabled={disabled}
                loading={busy}
                onClick={() => void add()}
              >
                Add {person.name}
              </Button>
            </>
          }
        />
      )}
    </>
  );
}
