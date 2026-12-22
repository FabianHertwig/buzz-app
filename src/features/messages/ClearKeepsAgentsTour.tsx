import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import {
  SchematicComposer,
  SchematicScene,
} from "../../shared/design-system/ui/Schematic";
import { Tour } from "../../shared/design-system/ui/Tour";
import { useOnScreen, useTourTurn } from "../tours/react";
import { unwrapService, useSteadyService } from "../../plugins/steady-service";
import type { Tours } from "../tours/service";
import { clearKeepsAgentsTourKey } from "./keep-agents-preference";

/** Below these, the picture would cover the conversation, so the card shows
 * its words alone. */
const PICTURE_MIN_COMPOSER_WIDTH = 480;
const PICTURE_MIN_WINDOW_HEIGHT = 640;

/** The composer whose clear asked, for each host's tours. A turn is the
 * card's, not a composer's, so with several on screen only this one asks for
 * it, shows it and gives it up. */
const owners = new WeakSet<Tours>();

const title = "Your agents stay tagged";
const description =
  "Clearing a message now keeps the agents it started with, so you can start over without tagging them again. Ask your agent to switch back anytime.";

/**
 * Explains, once, that clearing a message keeps its agents, just above the
 * composer that just did it, as soon as it does. It stays until the person
 * answers, even as they type on.
 */
export function ClearKeepsAgentsTour({
  tours: given,
  presented,
  clears,
  anchorRef,
  onAnswer,
}: {
  tours: Tours | undefined;
  presented: boolean;
  /** How many clears have kept agents here; a rise is a new one. */
  clears: number;
  /** The composer the card sits above. */
  anchorRef: RefObject<HTMLElement | null>;
  /** "old" turns the new way off; "keep", or closing it, keeps it. */
  onAnswer(answer: "keep" | "old"): void;
}) {
  const tours = useSteadyService(given);
  const [owns, setOwns] = useState(false);
  // Hiding a composer gives up its turn but leaves its clear unanswered.
  const [handled, setHandled] = useState(clears);
  const shown = useOnScreen(
    anchorRef,
    !!tours && presented && clears !== handled,
  );
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // The composer can remount its form; follow whichever one is there.
  useLayoutEffect(() => {
    setAnchor(anchorRef.current);
  });
  useEffect(() => {
    if (!tours || !shown) {
      setOwns(false);
      return;
    }
    const service = unwrapService(tours);
    if (owners.has(service)) {
      // A clear in another visible composer never moves the card.
      setHandled(clears);
      return;
    }
    owners.add(service);
    setOwns(true);
    return () => {
      owners.delete(service);
    };
  }, [tours, shown, clears]);
  const asking = shown && owns ? tours : undefined;
  const turn = useTourTurn(asking, clearKeepsAgentsTourKey);
  // Drop a clear that couldn't get a turn, such as after the last day.
  // A modal hides the card but leaves its turn in place.
  useEffect(() => {
    if (!turn && asking && asking.current() !== clearKeepsAgentsTourKey)
      setHandled(clears);
  }, [asking, clears, turn]);
  const roomy = useRoomForPicture(anchor, turn);
  if (!turn || !anchor) return null;
  return (
    <Tour
      open
      label="What’s new in clearing a message"
      pages={[
        {
          id: "clear-keeps-agents",
          title,
          description,
          ...(roomy && {
            visual: (
              <SchematicScene>
                <SchematicComposer />
              </SchematicScene>
            ),
          }),
        },
      ]}
      anchor={anchor}
      side="top"
      align="end"
      finishLabel="Keep it"
      declineLabel="Use the old way"
      onDismiss={(reason) => {
        setHandled(clears);
        tours?.end(clearKeepsAgentsTourKey);
        onAnswer(reason === "declined" ? "old" : "keep");
      }}
    />
  );
}

/** Whether the composer is wide enough, and the window tall enough, for the
 * card's picture. */
function useRoomForPicture(anchor: HTMLElement | null, watching: boolean) {
  const [roomy, setRoomy] = useState(true);
  useLayoutEffect(() => {
    if (!anchor || !watching) return;
    const measure = () =>
      setRoomy(
        anchor.getBoundingClientRect().width >= PICTURE_MIN_COMPOSER_WIDTH &&
          window.innerHeight >= PICTURE_MIN_WINDOW_HEIGHT,
      );
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(anchor);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [anchor, watching]);
  return roomy;
}
