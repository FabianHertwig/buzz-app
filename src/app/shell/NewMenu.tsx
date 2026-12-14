import { createPortal } from "react-dom";
import { useEffect, useRef } from "react";
import type { Agents } from "../../features/agents/service";
import type { Navigation } from "../../features/navigation/controller";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { soloDraftInput } from "../../features/solo/SoloDraft";
import { resumeSoloDraftTarget } from "../../features/channel-navigation/routes";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { PlusIcon } from "../../shared/design-system/icons";

type Props = {
  relay: RelayData;
  navigator: Navigation;
  agents?: Agents | undefined;
  triggerContainer?: HTMLElement | null;
  /** The New shortcut asks for it: starts a new chat, then reports closed. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/** The sidebar's +: it goes straight to a new chat. DMs start from their
 * own section. */
export function NewMenu(props: Props) {
  const connection = useRelayConnection(props.relay);
  return (
    <NewChatButton
      {...props}
      key={connection.scope ?? "disconnected"}
      session={connection.session}
      available={connection.status === "ready" || !!connection.cached}
    />
  );
}

function NewChatButton({
  relay,
  navigator,
  session,
  available,
  triggerContainer,
  open,
  onOpenChange,
}: Props & { session: RelaySession; available: boolean }) {
  const current = () => relay.snapshot().session === session;
  const start = () => {
    if (!current() || !available) return;
    const target = navigator.snapshot().entry?.target;
    const destination = resumeSoloDraftTarget(session.scope, target);
    // Already on the new chat: return typing to its composer.
    const input = destination === target ? soloDraftInput() : null;
    if (input) {
      input.focus();
      return;
    }
    void navigator.open(destination);
  };
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    if (!open) return;
    startRef.current();
    onOpenChange?.(false);
  }, [open, onOpenChange]);
  const button = (
    <IconButton
      disabled={!available}
      aria-label="New chat"
      title="New chat"
      shape="round"
      size="md"
      icon={<PlusIcon strokeWidth={2.5} size={18} />}
      onClick={start}
    />
  );
  return triggerContainer === undefined
    ? button
    : triggerContainer && createPortal(button, triggerContainer);
}
