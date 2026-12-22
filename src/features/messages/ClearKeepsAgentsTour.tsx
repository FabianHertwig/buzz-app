import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  SchematicComposer,
  SchematicScene,
} from "../../shared/design-system/ui/Schematic";
import { Tour } from "../../shared/design-system/ui/Tour";
import { hasOpenSuggestion } from "../../shared/design-system/overlayLayer";
import { useTourTurn } from "../tours/react";
import { unwrapService, useSteadyService } from "../../plugins/steady-service";
import { SETTLE_MS, type Tours } from "../tours/service";
import { clearKeepsAgentsTourKey } from "./keep-agents-preference";

/** Below these, the picture would cover the conversation, so the card shows
 * its words alone. */
const PICTURE_MIN_COMPOSER_WIDTH = 480;
const PICTURE_MIN_WINDOW_HEIGHT = 640;

/** How long a clear asks for a turn: past the tours' own wait before they
 * choose, so typing again at once doesn't lose it, and no longer, so the card
 * never opens long after the clear it explains. */
const ASK_MS = SETTLE_MS + 500;

/** The composer whose clear asked, for each host's tours. A turn is the
 * card's, not a composer's, so with several on screen only this one asks for
 * it, shows it and gives it up. */
const owners = new WeakMap<Tours, object>();

const title = "Your agents stay tagged";
const description =
  "Clearing a message now keeps the agents it started with, so you can start over without tagging them again. Ask your agent to switch back anytime.";

/**
 * Explains, once, that clearing a message keeps its agents, just above the
 * composer that just did it. Each clear asks for a tour turn briefly; without
 * one, the card waits for a later clear. Once shown it stays until the person
 * answers, even as they type on.
 */
export function ClearKeepsAgentsTour({
  tours: given,
  clears,
  anchorRef,
  onAnswer,
}: {
  tours: Tours | undefined;
  /** How many clears have kept agents here; a rise is a new one. */
  clears: number;
  /** The composer the card sits above. */
  anchorRef: RefObject<HTMLElement | null>;
  /** "old" turns the new way off; "keep", or closing it, keeps it. */
  onAnswer(answer: "keep" | "old"): void;
}) {
  const tours = useSteadyService(given);
  const [state, setState] = useState<"idle" | "asking" | "shown">("idle");
  const [self] = useState(() => ({}));
  const answered = useRef(clears);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // The composer can remount its form; follow whichever one is there.
  useLayoutEffect(() => {
    setAnchor(anchorRef.current);
  });
  const owns = state !== "idle";
  useEffect(() => {
    if (!tours || clears === answered.current) return;
    answered.current = clears;
    const service = unwrapService(tours);
    const owner = owners.get(service);
    if (owner && owner !== self) return;
    owners.set(service, self);
    setState((now) => (now === "shown" ? now : "asking"));
  }, [tours, clears, self]);
  useEffect(() => {
    if (!tours || !owns) return;
    const service = unwrapService(tours);
    return () => {
      if (owners.get(service) === self) owners.delete(service);
    };
  }, [tours, owns, self]);
  // Going away before `owns` commits gives the card up too.
  useEffect(() => {
    if (!tours) return;
    const service = unwrapService(tours);
    return () => {
      if (owners.get(service) === self) owners.delete(service);
    };
  }, [tours, self]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another clear starts the wait over.
  useEffect(() => {
    if (state !== "asking") return;
    const timer = setTimeout(() => setState("idle"), ASK_MS);
    return () => clearTimeout(timer);
  }, [state, clears]);
  const turn = useTourTurn(tours, clearKeepsAgentsTourKey, owns) && owns;
  const asked = turn && state === "asking";
  // Never over a list being picked from, such as mentions: that clear's turn
  // is let go, and a later clear asks again.
  useLayoutEffect(() => {
    if (asked) setState(hasOpenSuggestion(document) ? "idle" : "shown");
  }, [asked]);
  const roomy = useRoomForPicture(anchor, turn);
  if (!turn || state !== "shown" || !anchor) return null;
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
        setState("idle");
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
