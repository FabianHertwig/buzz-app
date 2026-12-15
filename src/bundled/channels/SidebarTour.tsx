import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import {
  SchematicCard,
  SchematicDropLine,
  SchematicGrip,
  SchematicPointer,
  SchematicRow,
  SchematicScene,
} from "../../shared/design-system/ui/Schematic";
import { Tour, type TourPage } from "../../shared/design-system/ui/Tour";
import { useUnseen } from "../../shared/design-system/ui/EducationHint";
import { useTourTurn } from "../../features/tours/react";
import {
  fromEarlierSidebarKey,
  sidebarTourKey,
  useSeen,
  useTours,
} from "./seen-context";
import { answerShownCommunities } from "./SidebarCardResize";
import { keepMessy, runTidyShow, tidyShow } from "./tidy-show";

export const sidebarTourPages: readonly TourPage[] = [
  {
    id: "welcome",
    title: "Meet the new sidebar",
    description:
      "Your conversations now live in workspaces you arrange. Here’s a quick look.",
    visual: (
      <SchematicScene still>
        <SchematicCard>
          <SchematicRow lead="channel" />
          <SchematicRow lead="person" tone="accent" />
          <SchematicRow lead="chat" />
        </SchematicCard>
        <SchematicCard>
          <SchematicRow lead="chat" />
          <SchematicRow lead="channel" />
        </SchematicCard>
      </SchematicScene>
    ),
  },
  {
    id: "anything",
    title: "Workspaces hold anything",
    description: "Put chats, channels and DMs together in any workspace.",
    visual: (
      <SchematicScene>
        <SchematicCard>
          <SchematicRow lead="channel" />
          <SchematicRow lead="person" enter={1} />
          <SchematicRow lead="chat" enter={2} />
          <SchematicRow lead="channel" enter={3} />
        </SchematicCard>
      </SchematicScene>
    ),
  },
  {
    id: "resize",
    title: "Resize a workspace",
    description:
      "Drag the handle to show more or fewer rows. Double-click it to show all.",
    visual: (
      <SchematicScene
        alternate={
          <SchematicCard
            visibleRows={2}
            motion="expand"
            grip={
              <SchematicGrip tone="accent">
                <SchematicPointer motion="double-tap" />
              </SchematicGrip>
            }
          >
            <SchematicRow lead="channel" />
            <SchematicRow lead="person" />
            <SchematicRow lead="chat" />
            <SchematicRow lead="channel" />
            <SchematicRow lead="person" />
          </SchematicCard>
        }
      >
        <SchematicCard
          visibleRows={2}
          motion="grow"
          grip={
            <SchematicGrip tone="accent">
              <SchematicPointer motion="drag" />
            </SchematicGrip>
          }
        >
          <SchematicRow lead="channel" />
          <SchematicRow lead="person" />
          <SchematicRow lead="chat" />
          <SchematicRow lead="channel" />
          <SchematicRow lead="person" />
        </SchematicCard>
      </SchematicScene>
    ),
  },
  {
    id: "reorder",
    title: "Reorder workspaces",
    description: "Drag a workspace by its header to move it.",
    visual: (
      <SchematicScene>
        <SchematicCard
          motion="lift"
          travel={2}
          header={<SchematicPointer motion="drag" />}
        >
          <SchematicRow lead="chat" tone="accent" />
        </SchematicCard>
        <SchematicCard motion="yield" travel={1} footer={<SchematicDropLine />}>
          <SchematicRow lead="channel" />
          <SchematicRow lead="person" />
        </SchematicCard>
      </SchematicScene>
    ),
  },
  {
    id: "tidy",
    title: "Want a tidier sidebar?",
    description:
      "We’ll trim each workspace to its 7 most recent. Drag a handle anytime to show more.",
    visual: (
      <SchematicScene>
        <SchematicCard visibleRows={2} motion="trim">
          <SchematicRow lead="channel" />
          <SchematicRow lead="person" />
          <SchematicRow lead="chat" />
          <SchematicRow lead="channel" />
          <SchematicRow lead="person" />
        </SchematicCard>
      </SchematicScene>
    ),
  },
];

/** Without a card to trim, the tour ends on reordering with no question. */
const untidyPages = sidebarTourPages.filter((page) => page.id !== "tidy");

/** Introduces custom workspaces once, beside the sidebar, to people who used
 * the earlier sidebar, when the tours service gives it a turn. */
export function SidebarTour({
  listRef,
  ready,
}: {
  listRef: RefObject<HTMLElement | null>;
  /** Wait for the sidebar's layout so the card does not jump as it settles. */
  ready: boolean;
}) {
  const seen = useSeen();
  const tours = useTours();
  // Only watch for the sidebar showing while the tour is still due.
  const due = useUnseen(seen, sidebarTourKey);
  const shown = useOnScreen(listRef, ready && due);
  const turn = useTourTurn(tours, sidebarTourKey, ready && shown);
  const [anchor, setAnchor] = useState<Element | null>(null);
  // Whether to ask about tidying, decided once as the tour opens: only when
  // some card would trim. A card crossing the default mid-tour doesn't add or
  // drop the question.
  const [asks, setAsks] = useState(false);
  useLayoutEffect(() => {
    if (!turn) return;
    setAnchor(listRef.current?.closest("aside") ?? null);
    setAsks(tidyShow.pending());
  }, [listRef, turn]);
  if (!turn || !anchor) return null;
  return (
    <Tour
      open
      label="What’s new in the sidebar"
      pages={asks ? sidebarTourPages : untidyPages}
      anchor={anchor}
      backdrop={{
        src: "/tour-card-bg.mp4",
        poster: "/tour-card-bg-poster.jpg",
      }}
      side="right"
      align="center"
      {...(asks && { finishLabel: "Tidy it up", declineLabel: "Stay messy" })}
      onDismiss={(reason) => {
        // The answer holds in this community; the others keep showing
        // everything, as the earlier sidebar did.
        const answer = () => {
          answerShownCommunities();
          seen?.mark(fromEarlierSidebarKey);
          tours?.end(sidebarTourKey);
        };
        // Without the question the tour just ends, keeping full any card that
        // turned trimmable since, so nothing trims without being asked.
        if (!asks) return tidyShow.pending() ? keepMessy(answer) : answer();
        // "Tidy it up" trims; "Stay messy", or closing early, keeps what shows.
        if (reason === "finished") void runTidyShow(answer);
        else keepMessy(answer);
      }}
    />
  );
}

/** Whether the sidebar can be seen: not hidden or tucked away, so a sidebar
 * nobody sees never takes the day's tour. */
function useOnScreen(ref: RefObject<HTMLElement | null>, ready: boolean) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!ready || !element) return;
    const check = () => setShown(!element.closest("[hidden], [inert]"));
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["hidden", "inert"],
      subtree: true,
    });
    return () => observer.disconnect();
  }, [ref, ready]);
  return shown;
}
