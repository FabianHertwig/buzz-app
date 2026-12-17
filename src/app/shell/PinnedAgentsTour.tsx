import { useLayoutEffect, useState } from "react";
import type { PagesReader } from "../../features/pages/service";
import type { RelaySession } from "../../features/relay/session";
import type { AgentChoicesSnapshot } from "../../features/agents/choices";
import { AskAgentChecklist } from "../../features/solo/AskAgentChecklist";
import type { RelayData } from "../../features/relay/service";
import { useChannelList, useRelayConnection } from "../../features/relay/react";
import { useSavedAgentState } from "../../features/solo/default-agent";
import { useAgentChoices } from "../../features/agents/use-choices";
import { bestieChat } from "../../bundled/bestie/chat";
import type { Tours } from "../../features/tours/service";
import { useTourTurn } from "../../features/tours/react";
import { Tour, type TourPage } from "../../shared/design-system/ui/Tour";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import {
  ArchiveIcon,
  ArrowRightIcon,
  ChatCircleIcon,
  LinkIcon,
  PointerIcon,
  RobotIcon,
  SidebarRightIcon,
} from "../../shared/design-system/icons";
import { BESTIE_PAGE } from "./bestie-context";
import { pinnedAgentsTourKey } from "./pinned-agents-tour";
import styles from "./PinnedAgentsTour.module.css";

function Agent() {
  return (
    <Avatar
      alt=""
      fallback="Agent"
      fallbackContent={<RobotIcon />}
      shape="squircle"
      fallbackSurface="accent"
      size="default"
    />
  );
}

function Overview({ bestie }: { bestie: boolean }) {
  return (
    <div className={styles.overview}>
      <section className={styles.topic}>
        <div className={styles.illustration} aria-hidden="true">
          <span className={styles.source}>
            <LinkIcon size={24} />
            <PointerIcon size={16} className={styles.pointer} />
          </span>
          <ArrowRightIcon size={16} />
          <Agent />
        </div>
        <div className={styles.copy}>
          <h3 className="text-label">Add context</h3>
          <p className="text-body-sm text-subtle">
            Drag a link to an agent, or drag the agent onto a message or
            channel.
          </p>
        </div>
      </section>
      <section className={styles.topic}>
        <div className={styles.illustration} aria-hidden="true">
          <ChatCircleIcon size={24} />
          <ArrowRightIcon size={16} />
          <SidebarRightIcon size={24} />
        </div>
        <div className={styles.copy}>
          <h3 className="text-label">Keep working</h3>
          <p className="text-body-sm text-subtle">
            Come back when your agent replies, or drag the chat to the side
            panel to keep it open.
          </p>
        </div>
      </section>
      <section className={styles.topic}>
        <div className={styles.illustration} aria-hidden="true">
          <ChatCircleIcon size={24} />
          <ArrowRightIcon size={16} />
          <ArchiveIcon size={24} />
        </div>
        <div className={styles.copy}>
          <h3 className="text-label">Save a chat</h3>
          <p className="text-body-sm text-subtle">
            Quick chats archive automatically. Move a chat to a workspace to
            keep it.
          </p>
        </div>
      </section>
      {bestie && (
        <p className={`${styles.bestie} text-body-sm`}>
          Your existing Bestie chat is in Direct messages.
        </p>
      )}
    </div>
  );
}

/** Ask owns the overview and roster; Tour owns the nonmodal frame and navigation. */
export function PinnedAgentsTour({
  anchor,
  tours,
  bestie,
  session,
  agents,
}: {
  anchor: Element;
  tours: Tours;
  bestie: boolean;
  session: RelaySession;
  agents: AgentChoicesSnapshot["selectable"];
}) {
  // Late inventory changes must not rewrite the transition note mid-introduction.
  const [showBestie] = useState(bestie);
  const pages: readonly TourPage[] = [
    {
      id: "overview",
      title: "Quick chats with your favorite agents",
      description: "Start a private chat from anywhere in Buzz.",
      content: <Overview bestie={showBestie} />,
      forwardLabel: "Choose your agents",
    },
    {
      id: "agents",
      title: "Choose your agents",
      description:
        "Choose as many or as few as you want. You can change this in Edit list.",
      content: <AskAgentChecklist session={session} agents={agents} />,
    },
  ];
  return (
    <Tour
      open
      label="Pinned agents tour"
      layout="overview"
      anchor={anchor}
      restoreAnchorFocus
      side="bottom"
      align="start"
      pages={pages}
      finishLabel="Done"
      onDismiss={() => {
        tours.end(pinnedAgentsTourKey);
      }}
    />
  );
}

/** Mounted through the existing app-overlay slot, after shell layout. */
export function PinnedAgentsIntroduction({
  relay,
  tours,
  pages: registeredPages,
}: {
  relay: RelayData;
  tours: Tours | undefined;
  pages: PagesReader;
}) {
  const connection = useRelayConnection(relay);
  const { session, scope, viewer } = connection;
  const saved = useSavedAgentState(session, scope ?? "");
  const choices = useAgentChoices(session, true, true);
  const list = useChannelList(session.channels);
  const [anchor, setAnchor] = useState<Element | null>(null);
  const { archived, status, readAt } = choices.archives;
  const agents = choices.selectable.filter(
    ({ pubkey }) => !archived.includes(pubkey),
  );
  const archivesReady =
    status === "unavailable" || status === "ready" || readAt !== undefined;
  const ready =
    connection.status === "ready" &&
    saved.read &&
    !saved.error &&
    list.status === "ready" &&
    !choices.pending &&
    choices.complete &&
    archivesReady &&
    agents.length > 0;
  useLayoutEffect(() => {
    if (!ready || !scope) {
      setAnchor(null);
      return;
    }
    const sync = () => {
      const element = document.querySelector("[data-agent-ask]");
      setAnchor(
        element?.getAttribute("data-agent-ask") === scope &&
          element.getAttribute("aria-expanded") !== "true"
          ? element
          : null,
      );
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-agent-ask", "aria-expanded"],
    });
    return () => observer.disconnect();
  }, [ready, scope]);
  const turn = useTourTurn(tours, pinnedAgentsTourKey, !!anchor && ready);
  if (!turn || !anchor || !ready || !tours) return null;
  const bestie =
    registeredPages.snapshot().some((page) => page.key === BESTIE_PAGE) &&
    !choices.archives.archived.includes(saved.agent ?? "") &&
    !!bestieChat(list.channels, viewer, saved.agent);
  return (
    <PinnedAgentsTour
      key={scope}
      anchor={anchor}
      tours={tours}
      bestie={bestie}
      session={session}
      agents={agents}
    />
  );
}
