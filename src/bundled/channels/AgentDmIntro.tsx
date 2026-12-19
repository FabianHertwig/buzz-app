// A new chat in an agent DM: who you're writing to, as the Agents page's own
// cards, above the composer, and the DM's recent chats below it. A team shows
// its card first and then each member's, in a carousel; one agent, its card.
// The carousel has one use, so it lives with this page, not the system.
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  AgentCard,
  TeamCard,
  type AgentProblem,
  agentProblemOf,
  agentProblemSentence,
  agentSummary,
} from "../../features/agents/AgentCard";
import { useAgentsSnapshot } from "../../features/agents/react";
import type {
  Agents,
  RegisteredAgentType,
} from "../../features/agents/service";
import type { AgentChat } from "../../features/channels/agent-chats";
import { selectProfiles } from "../../features/relay/profile-selection";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { WarningCircleIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { shortRelativeTimestamp } from "../../shared/relative-timestamp";
import { threadName } from "./ChannelThreads";
import { FadingLabel } from "./FadingLabel";
import styles from "./AgentDmIntro.module.css";

type Member = Readonly<{
  pubkey: string;
  name: string;
  picture?: string | undefined;
  community?: string | undefined;
}>;

export type IntroCard =
  | Readonly<{ kind: "team"; key: string; name: string; members: Member[] }>
  | (Member &
      Readonly<{
        kind: "agent";
        key: string;
        /** The model, or what keeps it from answering, as the Agents page
         * says it. Absent for an agent that isn't the viewer's. */
        detail?: string | undefined;
        problem?: AgentProblem | undefined;
        /** Its setup can be finished from here. */
        unfinished?: boolean | undefined;
      }>);

/** Only what stops an agent answering marks its card here: one on another
 * computer may be answering fine from there. */
function blocking(problem: AgentProblem | undefined) {
  return problem === "elsewhere" ? undefined : problem;
}

const noTypes: readonly RegisteredAgentType[] = [];
const noSubscribe = () => () => {};

/** The DM's cards: a team's card and then its members', or one agent's. */
export function useAgentDmCards(
  session: RelaySession,
  agents: Agents | undefined,
  channel: ChannelSummary | undefined,
): readonly IntroCard[] {
  const snapshot = useAgentsSnapshot(agents);
  const types = useSyncExternalStore(
    agents?.subscribe ?? noSubscribe,
    () => agents?.types() ?? noTypes,
    () => agents?.types() ?? noTypes,
  );
  const ids = (channel?.participants ?? []).join(":");
  const selection = useMemo(
    () => selectProfiles(session.profiles, ids ? ids.split(":") : []),
    [session.profiles, ids],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  return useMemo(() => {
    if (!channel || !ids) return [];
    const members = ids.split(":").map((pubkey): IntroCard => {
      const own = snapshot?.agents.find((agent) => agent.pubkey === pubkey);
      const profile = profiles.get(pubkey);
      const name = own?.name || profile?.name || "Agent";
      if (!own)
        return {
          kind: "agent",
          key: pubkey,
          pubkey,
          name,
          picture: profile?.picture,
        };
      const type = types.find((item) => item.key === own.type);
      return {
        kind: "agent",
        key: pubkey,
        pubkey,
        name,
        picture: own.picture ?? profile?.picture,
        community: own.relay || undefined,
        detail: agentSummary(own, type),
        problem: blocking(agentProblemOf(own, type)),
        unfinished: !!own.unfinished && own.place !== "elsewhere",
      };
    });
    if (members.length === 1) return members;
    return [
      {
        kind: "team",
        key: `team:${channel.id}`,
        name: channel.name,
        members: members.flatMap((card) =>
          card.kind === "agent" ? [card] : [],
        ),
      },
      ...members,
    ];
  }, [channel, ids, snapshot, types, profiles]);
}

/** Cards shown each side of the front one: a neighbour, then a faded edge. */
const REACH = 2;
const SWIPE = 40;

export function AgentCardCarousel({
  cards,
  front,
  onFront,
  onOpenAgent,
  onOpenTeam,
}: {
  cards: readonly IntroCard[];
  front: number;
  onFront: (index: number) => void;
  /** The front agent card's click: its profile. */
  onOpenAgent: (pubkey: string, trigger: HTMLElement) => void;
  /** The front team card's click: the DM's members. */
  onOpenTeam?: ((trigger: HTMLButtonElement) => void) | undefined;
}) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; moved: boolean } | undefined>(undefined);
  const dragged = useRef(false);
  const wheel = useRef({ delta: 0, at: 0 });
  const many = cards.length > 1;
  const move = (step: number) => {
    const next = Math.min(cards.length - 1, Math.max(0, front + step));
    if (next !== front) onFront(next);
  };
  // Keyboard moves keep focus on the card that comes to the front.
  const focusFront = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a new card comes to the front.
  useEffect(() => {
    if (!focusFront.current) return;
    focusFront.current = false;
    track.current
      ?.querySelector<HTMLElement>("[data-front] [data-card]")
      ?.focus({ preventScroll: true });
  }, [front]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (!many) return;
    const step =
      event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    focusFront.current = true;
    move(step);
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!many || event.button !== 0) return;
    drag.current = { x: event.clientX, moved: false };
  };
  const onPointerMove = (event: PointerEvent) => {
    const start = drag.current;
    if (!start) return;
    // Released somewhere the track didn't hear it: the drag is over.
    if (!(event.buttons & 1)) {
      onPointerUp();
      return;
    }
    const dx = event.clientX - start.x;
    if (Math.abs(dx) < SWIPE) return;
    // Once it's a drag, the track keeps the pointer until release, wherever
    // that happens. Not before, so a plain click still reaches its card.
    if (!start.moved) event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, moved: true };
    dragged.current = true;
    move(dx < 0 ? 1 : -1);
  };
  const onPointerUp = () => {
    drag.current = undefined;
    // The click that ends a drag doesn't also choose a card.
    setTimeout(() => {
      dragged.current = false;
    });
  };
  // A trackpad's sideways swipe moves one card per gesture.
  useEffect(() => {
    const element = track.current;
    if (!element || !many) return;
    const listener = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      event.preventDefault();
      const now = event.timeStamp;
      const gesture = wheel.current;
      if (now - gesture.at > 250) gesture.delta = 0;
      gesture.at = now;
      if (gesture.delta === Number.POSITIVE_INFINITY) return;
      gesture.delta += event.deltaX;
      if (Math.abs(gesture.delta) < SWIPE) return;
      onFrontRef.current(gesture.delta > 0 ? 1 : -1);
      gesture.delta = Number.POSITIVE_INFINITY;
    };
    element.addEventListener("wheel", listener, { passive: false });
    return () => element.removeEventListener("wheel", listener);
  }, [many]);
  const onFrontRef = useRef(move);
  onFrontRef.current = move;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys and drag move between the cards, which are themselves buttons.
    <div
      ref={track}
      className={styles.track}
      data-many={many || undefined}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onLostPointerCapture={onPointerUp}
    >
      {cards.map((card, index) => {
        const offset = index - front;
        if (Math.abs(offset) > REACH) return null;
        const isFront = offset === 0;
        const choose = (open: () => void) => {
          if (dragged.current) return;
          if (isFront) open();
          else onFront(index);
        };
        let body: ReactNode;
        if (card.kind === "team") {
          body = (
            <TeamCard
              data-card=""
              name={card.name}
              members={card.members}
              still={!isFront}
              tabIndex={isFront ? 0 : -1}
              aria-label={
                isFront ? `Show members of ${card.name}` : `Show ${card.name}`
              }
              onClick={(event) => {
                const trigger = event.currentTarget;
                choose(() => onOpenTeam?.(trigger));
              }}
            />
          );
        } else {
          const label = isFront
            ? `View ${card.name}’s profile`
            : `Show ${card.name}`;
          body = (
            <AgentCard
              data-card=""
              role="button"
              tabIndex={isFront ? 0 : -1}
              aria-label={label}
              title={isFront ? label : undefined}
              agent={card}
              community={card.community}
              detail={card.detail}
              still={!isFront}
              data-unavailable={card.problem ? "" : undefined}
              onClick={(event) => {
                const trigger = event.currentTarget;
                choose(() => onOpenAgent(card.pubkey, trigger));
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                const trigger = event.currentTarget;
                choose(() => onOpenAgent(card.pubkey, trigger));
              }}
            />
          );
        }
        return (
          <div
            key={card.key}
            className={styles.slot}
            style={
              {
                "--offset": offset,
                "--distance": Math.abs(offset),
              } as CSSProperties
            }
            data-front={isFront || undefined}
            data-edge={Math.abs(offset) === REACH || undefined}
            aria-hidden={Math.abs(offset) === REACH || undefined}
          >
            {body}
          </div>
        );
      })}
    </div>
  );
}

/** The DM's latest chats, opened as their nav rows open them. */
export function AgentRecentChats({
  scope,
  channelId,
  chats,
  onOpen,
}: {
  scope: string;
  channelId: string;
  chats: readonly AgentChat[];
  onOpen: (rootId: string) => void;
}) {
  if (!chats.length) return null;
  return (
    <nav className={styles.recent} aria-labelledby={`recent:${channelId}`}>
      <p
        id={`recent:${channelId}`}
        className={`${styles.recentLabel} text-body-sm`}
      >
        Recent
      </p>
      {chats.map((chat) => (
        <NavigationItem
          key={chat.root.id}
          type="button"
          variant="row"
          label={
            <FadingLabel className="text-body-sm">
              {threadName(scope, {
                channelId,
                rootId: chat.root.id,
                authorId: chat.root.authorId,
                preview: chat.root.content,
                createdAt: chat.root.createdAt,
                lastActiveAt: chat.lastActiveAt,
              })}
            </FadingLabel>
          }
          trailing={
            <span className={`${styles.recentTime} text-body-sm`}>
              {shortRelativeTimestamp(chat.lastActiveAt)}
            </span>
          }
          onClick={() => onOpen(chat.root.id)}
        />
      ))}
    </nav>
  );
}

/** At most three, newest first; with an agent in front, the ones it answered. */
export function recentChats(
  chats: readonly AgentChat[],
  agent: string | undefined,
) {
  return [...chats]
    .filter(
      (chat) =>
        !agent || chat.answers.some((answer) => answer.authorId === agent),
    )
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    .slice(0, 3);
}

/** What keeps the front agent from answering, in one line on the composer,
 * with its fix when there is one here. */
export function AgentProblemLine({
  card,
  onFinish,
}: {
  card: IntroCard | undefined;
  onFinish: (pubkey: string) => void;
}) {
  if (card?.kind !== "agent" || !card.problem) return null;
  const sentence = agentProblemSentence(card.name, card.problem);
  if (!sentence) return null;
  return (
    <p className={`${styles.problem} text-caption`}>
      <WarningCircleIcon
        size={12}
        className="text-warning"
        aria-hidden="true"
      />
      <span>{sentence}</span>
      {card.unfinished && (
        <Button
          size="inline"
          variant="ghost"
          onClick={() => onFinish(card.pubkey)}
        >
          Finish setup
        </Button>
      )}
    </p>
  );
}
