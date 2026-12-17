import {
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { PluginModule } from "../../plugins/api";
import type { Navigation } from "../../features/navigation/controller";
import type { PageNavigation } from "../../features/navigation/service";
import type {
  JsonValue,
  NavigationScope,
} from "../../features/navigation/targets";
import { useMentionArchives } from "../../features/messages/use-mention-archives";
import { useSavedAgentState } from "../../features/solo/default-agent";
import type { Agents } from "../../features/agents/service";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import {
  useChannelRoster,
  useRelayConnection,
} from "../../features/relay/react";
import { BestieIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { FullPageSurface } from "../../shared/design-system/ui/FullPageSurface";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import { useSavedHiddenDmIds } from "../channels/useHiddenDms";
import { BestieChooser } from "./BestieChooser";
import { directMessagePeer, verifiedDirectMessage } from "./chat";
import {
  PinnedBestie,
  useBestieVisitState,
  type BestieVisitState,
} from "./PinnedBestie";
import {
  bestieRoute,
  bestieDetailRoute,
  bestieInlineRoute,
  bestieConversationTarget,
  resolveBestieNavigation,
} from "./routes";
import { onBestieMade } from "../agents/BestieChoice";
import { bestieTab, formerBestieTab } from "./BestieTab";
import {
  readFormerHosted,
  seenAsBestie,
  rememberNewBestie,
  stopFormerCheckIns,
} from "./former";

export const inject = [
  "pages",
  "relay",
  "navigation",
  "agents",
  "settingsCards",
];
export const apply: PluginModule["apply"] = (ctx) => {
  ctx.agents.registerTab(
    bestieTab(ctx.relay, ctx.agents, ctx.navigation, ctx.settingsCards),
  );
  ctx.agents.registerTab(
    formerBestieTab(ctx.relay, ctx.agents, ctx.navigation, ctx.settingsCards),
  );
  // Whoever is Bestie, on any device, only it checks in.
  ctx.effect(() => stopFormerCheckIns(ctx.relay, ctx.agents));
  // A hosted former Bestie's memory is on its provider, read here for its tab.
  ctx.effect(() => readFormerHosted(ctx.relay, ctx.agents));
  // A Bestie made on this device starts out remembering its owner. One made
  // elsewhere keeps what it has, so memory turned off stays off.
  ctx.effect(() =>
    onBestieMade((pubkey) => {
      rememberNewBestie(ctx.relay, ctx.agents, pubkey).catch((error) =>
        console.warn("Bestie's memory wasn't turned on", error),
      );
    }),
  );
  ctx.pages.register({
    id: "bestie",
    title: "Bestie",
    layout: "workspace",
    // Keep saved destinations and plugin links working, without a second DM view.
    primary: false,
    handlesNavigation: true,
    conversationNavigation: true,
    route: {
      version: 1,
      validate: (params) =>
        !!(
          bestieRoute(params) ||
          bestieDetailRoute(params) ||
          bestieInlineRoute(params)
        ),
    },
    component: ({ navigation: pageNavigation }) => (
      <BestieDestination
        relay={ctx.relay}
        navigation={ctx.navigation}
        agents={ctx.agents}
        pageNavigation={pageNavigation}
      />
    ),
  });
};

function BestieStatus({ children }: { children: ReactNode }) {
  return (
    <div className="h-full min-h-0">
      <FullPageSurface aria-label="Bestie">
        <div className="flex h-full min-h-0 flex-col">
          <PanelHeader
            title={
              <PanelHeaderLabel
                title="Bestie"
                icon={<BestieIcon size="1rem" />}
              />
            }
          />
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
            <div className="w-full max-w-md">{children}</div>
          </div>
        </div>
      </FullPageSurface>
    </div>
  );
}

function RoutedBestie({
  session,
  scope,
  viewer,
  origin,
  params,
  targetScope,
  savedAgent,
  request,
  navigator,
}: {
  session: RelaySession;
  scope: string;
  viewer: string;
  origin: string;
  params: JsonValue | undefined;
  targetScope?: NavigationScope | undefined;
  savedAgent: string | undefined;
  request: PageNavigation;
  navigator: Navigation;
}) {
  const routed = useMemo(
    () =>
      bestieConversationTarget(
        params,
        targetScope ?? { viewer, communityOrigin: origin },
      ),
    [params, targetScope, viewer, origin],
  );
  const channels = useChannelRoster(session.channels);
  const hiddenIds = useSavedHiddenDmIds(scope);
  const dmVisibility = useSyncExternalStore(
    session.channelLifecycle.subscribe,
    session.channelLifecycle.snapshot,
    session.channelLifecycle.snapshot,
  );
  const channel = routed
    ? verifiedDirectMessage(channels.channels, viewer, routed.channelId)
    : undefined;
  const peer = channel && directMessagePeer(channel, viewer);
  const matches =
    !!peer && (peer === savedAgent || seenAsBestie(scope).includes(peer));
  const archives = useMentionArchives(session, matches);
  const checkingArchive =
    matches && (archives.status === "idle" || archives.status === "loading");
  const archiveError = matches && archives.status === "error";
  const dm =
    matches &&
    (archives.status === "ready" || archives.status === "unavailable") &&
    !archives.archived.some((key) => key === peer)
      ? channel
      : undefined;
  const hidden =
    !!dm && (hiddenIds.has(dm.id) || dmVisibility.hidden.includes(dm.id));
  const visitState: BestieVisitState = !routed
    ? "invalid"
    : dm
      ? "pending"
      : archiveError ||
          channels.status === "error" ||
          channels.status === "unavailable"
        ? "opened"
        : checkingArchive || channels.status !== "ready"
          ? "pending"
          : "invalid";
  useBestieVisitState(request, visitState);
  useEffect(() => {
    if (!routed || !dm || request.signal.aborted) return;
    if (!hidden || !peer || !session.directMessages.available) {
      resolveBestieNavigation(request, navigator, routed);
      return;
    }
    const controller = new AbortController();
    void session.directMessages
      .open([peer], controller.signal)
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted)
          resolveBestieNavigation(request, navigator, routed);
      });
    return () => controller.abort();
  }, [session, routed, dm, peer, hidden, request, navigator]);
  if (!routed)
    return (
      <BestieStatus>
        <EmptyState
          icon={<BestieIcon />}
          title="This link isn’t available"
          description="This saved Bestie address isn’t valid."
        />
      </BestieStatus>
    );
  if (dm)
    return (
      <BestieStatus>
        <LoadingRegion pending label="Opening your conversation…">
          <EmptyState
            icon={<BestieIcon />}
            title="Opening your conversation…"
            description="Taking you to this direct message."
          />
        </LoadingRegion>
      </BestieStatus>
    );
  if (archiveError)
    return (
      <BestieStatus>
        <EmptyState
          icon={<BestieIcon />}
          title="Your agents are unavailable"
          description={
            archives.error ??
            "Buzz couldn’t check whether this agent is archived."
          }
          action={
            <Button onClick={() => void session.archives.refresh()}>
              Try again
            </Button>
          }
        />
      </BestieStatus>
    );
  if (channels.status === "error" || channels.status === "unavailable")
    return (
      <BestieStatus>
        <EmptyState
          icon={<BestieIcon />}
          title="Your chats are unavailable"
          description={
            channels.error ??
            "Buzz couldn’t read your chats, so this link can’t be opened."
          }
          action={
            <Button
              onClick={() =>
                session.channels.refreshList
                  ? session.channels.refreshList()
                  : session.channels.ensureList()
              }
            >
              Try again
            </Button>
          }
        />
      </BestieStatus>
    );
  if (checkingArchive || channels.status !== "ready")
    return (
      <BestieStatus>
        <LoadingRegion pending label="Loading your chats…">
          <EmptyState
            icon={<BestieIcon />}
            title="Loading your conversation…"
            description="Checking this direct message."
          />
        </LoadingRegion>
      </BestieStatus>
    );
  return (
    <BestieStatus>
      <EmptyState
        icon={<BestieIcon />}
        title="This conversation isn’t available"
        description="This saved link doesn’t match an available Bestie conversation in this community."
      />
    </BestieStatus>
  );
}

function BestieDestination({
  relay,
  ...props
}: {
  relay: RelayData;
  navigation: Navigation;
  agents: Agents;
  pageNavigation?: PageNavigation | undefined;
}) {
  const connection = useRelayConnection(relay);
  const saved = useSavedAgentState(connection.session, connection.scope ?? "");
  const request = useMemo(
    () => props.pageNavigation?.forSession(relay, connection),
    [props.pageNavigation, relay, connection],
  );
  const target = request?.target;
  // A new account can still use an old setup link to reach the chooser.
  // Only a known Bestie (including a previous choice) can own a saved thread.
  const hasBestie =
    saved.agent ||
    (connection.scope && seenAsBestie(connection.scope).length > 0);
  const route = target?.kind === "page" && hasBestie ? target.route : undefined;
  const established =
    connection.status === "ready" &&
    !!connection.viewer &&
    !!connection.origin &&
    !!connection.scope?.endsWith(`:${connection.viewer}`);
  const waitingForVisit = !route && !!saved.agent && !request;
  const delegatesToChild =
    (!!route && !!request && established && saved.read && !saved.error) ||
    (!route && !waitingForVisit && saved.read && !saved.error && !!saved.agent);
  const visitState: BestieVisitState | undefined =
    delegatesToChild || waitingForVisit
      ? undefined
      : !established && (route || !saved.agent)
        ? connection.status === "connecting"
          ? "pending"
          : "opened"
        : !saved.read || saved.error
          ? saved.error
            ? "opened"
            : "pending"
          : "opened";
  useBestieVisitState(request, visitState);
  if (
    route &&
    request &&
    saved.read &&
    !saved.error &&
    established &&
    connection.scope &&
    connection.viewer &&
    connection.origin
  ) {
    return (
      <RoutedBestie
        session={connection.session}
        scope={connection.scope}
        viewer={connection.viewer}
        origin={connection.origin}
        params={route.params}
        savedAgent={saved.agent}
        targetScope={
          target?.kind === "page" ? (target.scope ?? undefined) : undefined
        }
        request={request}
        navigator={props.navigation}
      />
    );
  }
  // PageView can mount before it supplies this visit's navigation. Wait for
  // that address before opening the default DM, or a saved thread is lost.
  if (waitingForVisit) return null;
  if (!established && (route || !saved.agent))
    return (
      <BestieStatus>
        <EmptyState
          icon={<BestieIcon />}
          title={
            connection.status === "connecting"
              ? "Connecting…"
              : connection.status === "error"
                ? "This community is unavailable"
                : "No community selected"
          }
          description={
            connection.status === "connecting"
              ? "Your Bestie opens once this community is connected."
              : (connection.error ??
                "Choose a community to continue with your Bestie.")
          }
          action={
            connection.status === "error" ? (
              <Button onClick={relay.tryAgain}>Retry connection</Button>
            ) : undefined
          }
        />
      </BestieStatus>
    );
  if (!saved.read || saved.error)
    return (
      <BestieStatus>
        <EmptyState
          icon={<BestieIcon />}
          title={
            saved.error ? "Your Bestie is unavailable" : "Loading your Bestie…"
          }
          description={
            saved.error ? (
              <span role="alert">{saved.error}</span>
            ) : (
              <span role="status">Reading your saved choice.</span>
            )
          }
          action={
            saved.error ? (
              <Button onClick={saved.retry}>Try again</Button>
            ) : undefined
          }
        />
      </BestieStatus>
    );
  return saved.agent ? (
    <PinnedBestie
      relay={relay}
      navigator={props.navigation}
      agents={props.agents}
      navigation={request}
    />
  ) : (
    <BestieStatus>
      <BestieChooser
        key={connection.scope}
        session={connection.session}
        scope={connection.scope ?? ""}
        community={connection.origin}
        agents={props.agents}
      />
    </BestieStatus>
  );
}
