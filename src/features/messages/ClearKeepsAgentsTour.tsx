import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import {
  SchematicComposer,
  SchematicScene,
} from "../../shared/design-system/ui/Schematic";
import { Tour } from "../../shared/design-system/ui/Tour";
import { useTourTurn } from "../tours/react";
import type { Tours } from "../tours/service";
import { clearKeepsAgentsTourKey } from "./keep-agents-preference";

/** Below these, the picture would cover the conversation, so the card shows
 * its words alone. */
const PICTURE_MIN_COMPOSER_WIDTH = 480;
const PICTURE_MIN_WINDOW_HEIGHT = 640;

const title = "Your agents stay tagged";
const description =
  "Clearing a message now keeps the agents it started with, so you can start over without tagging them again. Ask your agent to switch back anytime.";

/**
 * Explains, once, that clearing a message keeps its agents, just above the
 * composer that just did it. It asks for a tour turn while `asking`, and once
 * shown keeps it until the person answers, even as they type on.
 */
export function ClearKeepsAgentsTour({
  tours,
  asking,
  anchorRef,
  onAnswer,
}: {
  tours: Tours | undefined;
  /** A clear just kept agents and the message still holds only them. */
  asking: boolean;
  /** The composer the card sits above. */
  anchorRef: RefObject<HTMLElement | null>;
  /** "old" turns the new way off; "keep", or closing it, keeps it. */
  onAnswer(answer: "keep" | "old"): void;
}) {
  const [held, setHeld] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // The composer can remount its form; follow whichever one is there.
  useLayoutEffect(() => {
    setAnchor(anchorRef.current);
  });
  const turn = useTourTurn(
    tours,
    clearKeepsAgentsTourKey,
    !!anchor && (asking || held),
  );
  useEffect(() => {
    if (turn) setHeld(true);
  }, [turn]);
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
        setHeld(false);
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
