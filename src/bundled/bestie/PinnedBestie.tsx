import { useEffect, useState, useSyncExternalStore } from "react";
import { AgentPortrait } from "../agents/AgentCard";
import { useSavedHiddenDmIds } from "../channels/useHiddenDms";
import type { Navigation } from "../../features/navigation/controller";
import type { PageNavigation } from "../../features/navigation/service";
import type { Agents } from "../../features/agents/service";
import { useAgentChoices } from "../../features/agents/use-choices";
import {
  useChannelRoster,
  useRelayConnection,
} from "../../features/relay/react";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { useSavedAgent } from "../../features/solo/default-agent";
import { RobotIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { FullPageSurface } from "../../shared/design-system/ui/FullPageSurface";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import { bestieChat } from "./chat";
import { BestieChooser } from "./BestieChooser";
import { bestieDirectMessageTarget, resolveBestieNavigation } from "./routes";

export type BestieVisitState = "pending" | "opened" | "invalid";

/** Own the Bestie visit lifecycle: transient redirect hops pass through Back
 * history while pending; settled interactive states complete and stay in Back. */
export function useBestieVisitState(
  navigation: PageNavigation | undefined,
  state: BestieVisitState | undefined,
) {
  useEffect(() => {
    if (!navigation || !state || navigation.signal.aborted) return;
    if (state === "pending") return navigation.passThrough(() => true);
    if (state === "opened") navigation.complete({ status: "opened" });
    else navigation.complete({ status: "failed", reason: "invalid-target" });
  }, [navigation, state]);
}

/** Compatibility entry: account-saved Besties open their ordinary verified DM. When no choice is
 * saved, the caller renders the Bestie chooser instead. */
export function PinnedBestie({
  relay,
  navigator,
  agents,
  navigation,
}: {
  relay: RelayData;
  navigator: Navigation;
  agents: Agents;
  navigation?: PageNavigation | undefined;
}) {
  const connection = useRelayConnection(relay);
  const { session, scope, viewer } = connection;
  const saved = useSavedAgent(session, scope ?? "");
  const active =
    connection.status === "ready" &&
    !!scope &&
    !!viewer &&
    scope.endsWith(`:${viewer}`);
  const choices = useAgentChoices(session, active, active);
  const known = choices.identities.find((choice) => choice.pubkey === saved);
  const archivesPending =
    choices.archives.status === "idle" || choices.archives.status === "loading";
  const archivesSettled =
    choices.archives.status === "ready" ||
    choices.archives.status === "unavailable";
  const archived = !!saved && choices.archives.archived.includes(saved);
  const discoveryPending =
    archivesPending ||
    (!choices.error &&
      (choices.pending ||
        (choices.status !== "error" &&
          (choices.status !== "ready" || !choices.complete))));
  const agent =
    active && !discoveryPending && archivesSettled && !archived
      ? choices.selectable.find((choice) => choice.pubkey === saved)
      : undefined;
  const channels = useChannelRoster(session.channels);
  // Match promotion: incomplete discovery cannot strand a verified existing DM
  // once archive evidence has settled without archiving this Bestie. Only a
  // selectable agent below may open a conversation that is missing.
  const channel =
    active &&
    saved &&
    !discoveryPending &&
    archivesSettled &&
    !archived &&
    (agent || choices.status !== "ready" || !choices.complete)
      ? bestieChat(channels.channels, viewer, saved)
      : undefined;
  const identity = agent ?? known;
  const name = identity ? (identity.managedName ?? identity.name) : "Bestie";
  const icon = identity ? (
    <AgentPortrait
      agent={{ name, picture: identity.avatar }}
      community={connection.origin}
    />
  ) : (
    <RobotIcon size="1rem" />
  );
  const header = (
    <PanelHeader title={<PanelHeaderLabel title={name} icon={icon} />} />
  );
  let content: React.ReactNode;
  let visitState: BestieVisitState | undefined;
  if (!active || !scope) {
    visitState = connection.status === "connecting" ? "pending" : "opened";
    content = (
      <Notice
        title={
          connection.status === "connecting"
            ? "Connecting…"
            : connection.status === "error"
              ? "This community is unavailable"
              : "No community selected"
        }
        description={
          connection.status === "connecting"
            ? "Your bestie conversation opens once this community is connected."
            : (connection.error ??
              "Choose a community to chat with your bestie.")
        }
        action={
          connection.status === "error" ? (
            <Button onClick={relay.tryAgain}>Retry connection</Button>
          ) : undefined
        }
      />
    );
  } else if (channel && saved) {
    content = (
      <DirectMessage
        key={saved}
        session={session}
        scope={scope}
        navigator={navigator}
        navigation={navigation}
        agent={{ pubkey: saved, name }}
        channel={channel}
      />
    );
  } else if (!agent) {
    if (discoveryPending) {
      visitState = "pending";
      content = (
        <LoadingRegion pending label="Loading your Bestie…">
          <Notice
            title="Loading your Bestie…"
            description="Reading the agents available in this community."
          />
        </LoadingRegion>
      );
    } else if (
      choices.error ||
      choices.archives.error ||
      !choices.complete ||
      !archivesSettled
    ) {
      visitState = "opened";
      content = (
        <Notice
          title="Your agents are unavailable"
          description={
            choices.error ??
            choices.archives.error ??
            "Buzz couldn’t finish reading your agents."
          }
          action={
            <Button
              onClick={() =>
                void session.agentChoices.refresh(true, { fresh: true })
              }
            >
              Try again
            </Button>
          }
        />
      );
    } else {
      visitState = "opened";
      content = (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
          <div className="w-full max-w-md">
            <BestieChooser
              key={scope}
              session={session}
              scope={scope}
              community={connection.origin}
              agents={agents}
              title={`${name} is no longer here`}
              description="Choose an eligible agent, or create one to make your new Bestie."
            />
          </div>
        </div>
      );
    }
  } else if (channels.status === "error" || channels.status === "unavailable") {
    visitState = "opened";
    content = (
      <Notice
        title="Your chats are unavailable"
        description={
          channels.error ??
          "Buzz couldn’t read your chats, so this one can’t be opened."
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
    );
  } else if (channels.status !== "ready") {
    visitState = "pending";
    content = (
      <LoadingRegion pending label="Loading your chats…">
        <Notice
          title="Loading your conversation…"
          description={`Looking for your DM with ${name}.`}
        />
      </LoadingRegion>
    );
  } else {
    content = (
      <DirectMessage
        key={agent.pubkey}
        session={session}
        scope={scope}
        navigator={navigator}
        navigation={navigation}
        agent={{ pubkey: agent.pubkey, name }}
        channel={undefined}
      />
    );
  }
  useBestieVisitState(navigation, visitState);
  return (
    <div className="h-full min-h-0">
      <FullPageSurface aria-label="Bestie">
        <div className="flex h-full min-h-0 flex-col">
          {header}
          {content}
        </div>
      </FullPageSurface>
    </div>
  );
}

function DirectMessage({
  session,
  scope,
  navigator,
  navigation,
  agent,
  channel,
}: {
  session: RelaySession;
  scope: string;
  navigator: Navigation;
  navigation?: PageNavigation | undefined;
  agent: { pubkey: string; name: string };
  channel: ChannelSummary | undefined;
}) {
  const [attempt, retry] = useState(0);
  const [error, setError] = useState<string>();
  const hiddenIds = useSavedHiddenDmIds(scope);
  const dmVisibility = useSyncExternalStore(
    session.channelLifecycle.subscribe,
    session.channelLifecycle.snapshot,
    session.channelLifecycle.snapshot,
  );
  const hidden =
    !!channel &&
    (hiddenIds.has(channel.id) || dmVisibility.hidden.includes(channel.id));
  useBestieVisitState(navigation, error ? "opened" : "pending");
  const openingId = navigation?.openingId;
  const navigationSignal = navigation?.signal;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry deliberately starts a fresh open attempt.
  useEffect(() => {
    if (channel || !openingId || !navigationSignal || navigationSignal.aborted)
      return;
    const controller = new AbortController();
    setError(undefined);
    void (async () => {
      try {
        const latest = session.agentChoices.snapshot();
        const latestArchivesSettled =
          latest.archives.status === "ready" ||
          latest.archives.status === "unavailable";
        if (
          latest.pending ||
          !latest.complete ||
          latest.status !== "ready" ||
          !latestArchivesSettled ||
          latest.archives.archived.includes(agent.pubkey) ||
          !latest.selectable.some((choice) => choice.pubkey === agent.pubkey)
        )
          throw new Error(
            "This agent is no longer available in this community.",
          );
        await session.directMessages.open([agent.pubkey], controller.signal);
        if (
          !controller.signal.aborted &&
          !bestieChat(
            session.channels.list().channels,
            session.viewer,
            agent.pubkey,
          )
        )
          throw new Error(
            "Buzz couldn’t verify your direct message with this agent.",
          );
      } catch (reason) {
        if (!controller.signal.aborted)
          setError(
            reason instanceof Error
              ? reason.message
              : "Buzz couldn’t open this conversation.",
          );
      }
    })();
    return () => controller.abort();
  }, [session, agent.pubkey, channel, attempt, openingId, navigationSignal]);
  useEffect(() => {
    if (!channel || !session.viewer || !navigation || navigation.signal.aborted)
      return;
    const target = bestieDirectMessageTarget(channel.id, {
      viewer: session.viewer,
      communityOrigin: scope.slice(0, -(session.viewer.length + 1)),
    });
    if (!target) {
      navigation.complete({ status: "failed", reason: "invalid-target" });
      return;
    }
    if (!hidden || !session.directMessages.available) {
      resolveBestieNavigation(navigation, navigator, target);
      return;
    }
    const controller = new AbortController();
    void session.directMessages
      .open([agent.pubkey], controller.signal)
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted)
          resolveBestieNavigation(navigation, navigator, target);
      });
    return () => controller.abort();
  }, [session, scope, channel, hidden, agent.pubkey, navigation, navigator]);
  if (error || attempt > 0)
    return (
      <Notice
        title="Couldn’t open this conversation"
        description={error ?? `Trying your DM with ${agent.name} again…`}
        announce={error ? "alert" : "status"}
        action={
          <Button loading={!error} onClick={() => retry((value) => value + 1)}>
            Try again
          </Button>
        }
      />
    );
  return (
    <LoadingRegion
      pending
      label={`Opening your conversation with ${agent.name}…`}
    >
      <Notice
        title="Opening your conversation…"
        description={`Connecting to your DM with ${agent.name}.`}
      />
    </LoadingRegion>
  );
}

function Notice({
  title,
  description,
  action,
  announce,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
  announce?: "alert" | "status" | undefined;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6">
      <EmptyState
        icon={<RobotIcon />}
        title={title}
        description={
          announce ? <span role={announce}>{description}</span> : description
        }
        action={action}
      />
    </div>
  );
}
