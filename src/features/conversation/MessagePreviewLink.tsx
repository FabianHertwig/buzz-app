import {
  useContext,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from "react";
import { buzzLinkTarget, isBuzzLink } from "../navigation/buzz-links";
import type { Navigation } from "../navigation/controller";
import { openFromPanel, PanelPane } from "../panels/opening-pane";
import { channelAt } from "../relay/list-index";
import { safeLinkUrl } from "../relay/message-content";
import { splitPartition } from "../relay/partition";
import type { RelaySession } from "../relay/session";
import { useConversationPresentation } from "./ConversationPresentation";

const subscribeNever = () => () => {};

/** No lookups, renderer claims, menus or hover work. Only local evidence can
 * make a channel link actionable. Recheck that evidence on activation too. */
export function MessagePreviewLink({
  url,
  children,
  session,
  scope: suppliedScope,
  navigation,
  onOpenLink,
  canOpenLink,
}: {
  url: string;
  children: ReactNode;
  session?: RelaySession | undefined;
  scope?: string | undefined;
  navigation?: Navigation | undefined;
  canOpenLink?: ((url: string) => boolean) | undefined;
  onOpenLink(url: string): boolean;
}) {
  const active = useConversationPresentation();
  const pane = useContext(PanelPane);
  const scope = splitPartition(session?.scope ?? suppliedScope ?? "");
  const internal = isBuzzLink(url, scope?.communityOrigin);
  const target =
    internal && scope?.viewer && scope.viewer === session?.viewer
      ? buzzLinkTarget(url, scope)
      : null;
  // Only this community's channels are known here.
  const id =
    target?.kind === "conversation" &&
    target.scope.communityOrigin === scope?.communityOrigin
      ? target.channelId
      : undefined;
  const channels = session?.channels;
  const readable = () => {
    if (!id) return true;
    if (!channels || channels.revoked?.(id)) return false;
    const reference = channels.describe?.(id);
    return reference
      ? reference.state === "found" && reference.readable !== false
      : !!channelAt(channels.list().channels, id);
  };
  const available = useSyncExternalStore(
    (id && channels?.subscribeList) || subscribeNever,
    readable,
    readable,
  );
  const href = internal ? (target ? url : undefined) : safeLinkUrl(url);
  if (!active || !available || !href) return <span>{children}</span>;
  const web = internal ? undefined : new URL(href);
  const malformedCommunityLink =
    web &&
    web.origin === scope?.communityOrigin &&
    /^\/open(?:\/|$)/.test(web.pathname);
  const unavailableRoute =
    target && !navigation && canOpenLink && !canOpenLink(url);
  if (malformedCommunityLink || unavailableRoute)
    return <span>{children}</span>;

  const activate = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented) return;
    if (target) {
      event.preventDefault();
      event.stopPropagation();
      if (readable() && !onOpenLink(url) && navigation)
        openFromPanel(navigation, target, pane);
      return;
    }
    // Modified external links follow the browser or the desktop host's
    // window-level opener. An ordinary click offers the caller first refusal.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    if (onOpenLink(href)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={activate}
      onAuxClick={
        target
          ? (event) => {
              if (event.button === 1) activate(event);
            }
          : undefined
      }
    >
      {children}
    </a>
  );
}
