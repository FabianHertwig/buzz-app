import type { ReactNode } from "react";
import {
  ArchiveIcon,
  EyeSlashIcon,
  SignOutIcon,
  TrashIcon,
  WarningCircleIcon,
} from "../../shared/design-system/icons";
import {
  MenuIcon,
  MenuItem,
  MenuSeparator,
  useValueAtMenuOpen,
} from "../../shared/design-system/ui/Menu";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { LifecycleNoun } from "./ChannelLifecycleDialog";
import {
  ownerAgentGrant,
  type ChannelLifecycleAction,
} from "../../features/relay/channel-lifecycle-protocol";
import {
  useLifecycleOffer,
  useLifecycleOwnerPending,
  type LifecycleSession,
} from "./useLifecycleOffer";

type LifecycleGrant =
  | "canHide"
  | "canLeave"
  | "canArchive"
  | "canUnarchive"
  | "canDelete";

export function ChannelLifecycleMenu({
  channel,
  session,
  choose,
  disabled,
  separator,
  noun = "channel",
  render = (items) => items,
}: {
  channel: ChannelSummary;
  session: LifecycleSession;
  choose(action: ChannelLifecycleAction): void;
  disabled: boolean;
  separator: boolean;
  noun?: LifecycleNoun;
  render?(items: ReactNode): ReactNode;
}) {
  const offer = useLifecycleOffer(session, channel);
  const ownerPending = useLifecycleOwnerPending(session, channel);
  // The menu keeps the actions it opened with, so nothing moves under the
  // pointer. One that isn't offered now is unavailable: it was withdrawn, or
  // Buzz is still finding out whether the viewer owns the owner's agent.
  const opened = useValueAtMenuOpen(
    offer && ownerPending ? ownerAgentGrant(offer, !!channel.archived) : offer,
  );
  const shows = (can: LifecycleGrant) => !!opened?.[can];
  const blocked = (can: LifecycleGrant) => disabled || !offer?.[can];
  // Archive never turns into Unarchive in place: that's a different action.
  const archive = opened?.canUnarchive ? "canUnarchive" : "canArchive";
  if (!session.channelLifecycle.available)
    return render(
      <>
        {separator && <MenuSeparator />}
        <MenuItem disabled>
          <MenuIcon>
            <WarningCircleIcon size={14} />
          </MenuIcon>
          Channel actions unavailable on this connection
        </MenuItem>
      </>,
    );
  if (
    !(
      shows("canHide") ||
      shows(archive) ||
      shows("canDelete") ||
      shows("canLeave")
    )
  )
    return render(null);
  return render(
    <>
      {separator && <MenuSeparator />}
      {shows("canHide") ? (
        <MenuItem disabled={blocked("canHide")} onClick={() => choose("hide")}>
          <MenuIcon>
            <EyeSlashIcon size={14} />
          </MenuIcon>
          Hide conversation
        </MenuItem>
      ) : (
        <>
          {shows("canLeave") && (
            <MenuItem
              disabled={blocked("canLeave")}
              onClick={() => choose("leave")}
            >
              <MenuIcon>
                <SignOutIcon size={14} />
              </MenuIcon>
              Leave {noun}
            </MenuItem>
          )}
          {shows(archive) && (
            <MenuItem
              disabled={blocked(archive)}
              onClick={() =>
                choose(archive === "canUnarchive" ? "unarchive" : "archive")
              }
            >
              <MenuIcon>
                <ArchiveIcon size={14} />
              </MenuIcon>
              {archive === "canUnarchive"
                ? `Unarchive ${noun}`
                : `Archive ${noun}`}
            </MenuItem>
          )}
          {shows("canDelete") && (
            <MenuItem
              tone="danger"
              disabled={blocked("canDelete")}
              onClick={() => choose("delete")}
            >
              <MenuIcon>
                <TrashIcon size={14} />
              </MenuIcon>
              Delete {noun}
            </MenuItem>
          )}
        </>
      )}
    </>,
  );
}
