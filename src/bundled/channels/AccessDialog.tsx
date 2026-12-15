import {
  createContext,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import { resolveMatch, type Contribution } from "../../plugins/contributions";
import { ContributionBoundary } from "../../features/conversation/ContributionBoundary";
import type {
  AccessDialog,
  Conversation,
} from "../../features/conversation/service";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import {
  GlobeIcon,
  LockIcon,
  ShareIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { MenuIcon, MenuItem } from "../../shared/design-system/ui/Menu";

type Target = { session: RelaySession; channel: ChannelSummary };
type Request = Target & { entry: Contribution<AccessDialog> };
const Access = createContext<{
  entries: readonly Contribution<AccessDialog>[];
  open(request: Request): void;
} | null>(null);

// Own the dialog outside its trigger. Sidebar menus unmount on selection and
// the selected chat may be different from the one that was right-clicked.
export function AccessProvider({
  reader,
  relay,
  children,
}: {
  relay: RelayData;
  reader: Conversation["accessDialogs"];
  children: ReactNode;
}) {
  const { session } = useRelayConnection(relay);
  const entries = useSyncExternalStore(
    reader.subscribe,
    reader.snapshot,
    reader.snapshot,
  );
  const [request, setRequest] = useState<Request>();
  const Dialog = request?.entry.component;
  const close = () => setRequest(undefined);
  const current =
    request && request.session === session && entries.includes(request.entry);
  if (request && !current) setRequest(undefined);
  return (
    <Access.Provider value={{ entries, open: setRequest }}>
      {children}
      {current && Dialog && (
        <ContributionBoundary
          key={request.channel.id}
          resetIdentity={request.entry}
          fallback={null}
          onFailedChange={(failed) => {
            if (failed) close();
          }}
        >
          <Dialog
            session={request.session}
            channelId={request.channel.id}
            close={close}
          />
        </ContributionBoundary>
      )}
    </Access.Provider>
  );
}

export function useAccessAction(
  session: RelaySession,
  channel: ChannelSummary,
) {
  const context = useContext(Access);
  if (
    !context ||
    !channel.visibility ||
    channel.cached ||
    channel.archived ||
    channel.pending ||
    channel.readOnly
  )
    return;
  const entry = resolveMatch(context.entries, { session, channel });
  if (!entry) return;
  return {
    label: entry.label,
    open: () => context.open({ session, channel, entry }),
  };
}

export function AccessButton({ session, channel }: Target) {
  const action = useAccessAction(session, channel);
  if (!action) return null;
  const isPublic = channel.visibility === "public";
  const title = isPublic
    ? "Public chat. Everyone in this community can read it."
    : "Private chat. Only members can read it.";
  return (
    <Button
      size="sm"
      variant="outline-subtle"
      title={title}
      aria-label={`${title} ${action.label}`}
      onClick={action.open}
    >
      {isPublic ? <GlobeIcon size={16} /> : <LockIcon size={16} />}
      {isPublic ? "Public · " : ""}
      {action.label}
    </Button>
  );
}

export function AccessMenuItem({ session, channel }: Target) {
  const action = useAccessAction(session, channel);
  return action ? (
    <MenuItem onClick={action.open}>
      <MenuIcon>
        <ShareIcon size={14} />
      </MenuIcon>
      {action.label}
    </MenuItem>
  ) : null;
}
