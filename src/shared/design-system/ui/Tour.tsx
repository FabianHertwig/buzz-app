import type { PopoverRoot as BasePopoverRoot } from "@base-ui/react/popover";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type PointerEvent,
  type ReactNode,
} from "react";
import { XIcon } from "../icons/index";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import {
  PopoverDescription,
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
} from "./Popover";

export type TourPage = {
  id: string;
  title: string;
  description?: ReactNode;
  /** Decorative illustration, usually a Schematic scene. Hidden from assistive
   * tech. Without one, the page is its words and answers alone, as where
   * there's no room for a picture. */
  visual?: ReactNode;
};

/** How long the announcement's live region is there, empty, before its words
 * go in: screen readers speak only changes to a region they already know. */
const ANNOUNCE_MS = 150;

/** Speaks a page that opens as a choice, once. It takes no focus and has no
 * page change to be heard through, so nothing else would mention it. */
function OpeningAnnouncement({ page }: { page: TourPage }) {
  const [spoken, setSpoken] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSpoken(true), ANNOUNCE_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="sr-only" role="status" aria-atomic="true">
      {spoken && (
        <>
          <p>{page.title}</p>
          {page.description != null && <div>{page.description}</div>}
        </>
      )}
    </div>
  );
}

type TourProps = {
  open: boolean;
  /** Called once the person finishes or dismisses the tour. */
  onDismiss: (reason: "finished" | "declined" | "dismissed") => void;
  /** The last page's forward action; "Got it" by default. */
  finishLabel?: string;
  /** Turns the last page into a choice under its copy: this answer declines,
   * finishLabel accepts, and the footer keeps only Back. */
  declineLabel?: string;
  pages: readonly TourPage[];
  /** Names the tour for assistive tech, such as "What's new in the sidebar". */
  label: string;
  /** A looping video behind every page's illustration. It keeps playing
   * across pages, and reduced motion holds its poster frame. */
  backdrop?: { src: string; poster?: string };
} & Pick<
  ComponentProps<typeof PopoverPopup>,
  "anchor" | "side" | "align" | "sideOffset" | "alignOffset"
>;

/**
 * A short paged introduction that floats beside the feature it explains. It
 * never takes focus on its own or closes on an outside click, so work can
 * continue around it; the close button, or Escape from inside it, dismisses
 * it. It opens at its
 * anchor, and the person can drag it by any spot that is not a control.
 */
export function Tour({
  open,
  onDismiss,
  finishLabel = "Got it",
  declineLabel,
  pages,
  label,
  backdrop,
  side = "right",
  align = "end",
  sideOffset = 12,
  alignOffset,
  anchor,
}: TourProps) {
  const [index, setIndex] = useState(0);
  const [reducedMotion] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
  const labelId = useId();
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const grab = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element).closest("button, a, input")) return;
    drag.current = {
      id: event.pointerId,
      x: event.clientX - offset.x,
      y: event.clientY - offset.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    setOffset({ x: event.clientX - start.x, y: event.clientY - start.y });
  };
  const release = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id === event.pointerId) drag.current = null;
  };
  const tour = useRef<HTMLDivElement>(null);
  // Focus was in the tour when the page changed, so a control the new page
  // removes hands it on instead of dropping it: Back, gone on the first page,
  // to Next; Next, replaced by the choice, to the question itself, so no
  // stray press answers it and both answers are a Tab away.
  const focused = useRef(false);
  const forward = (target: HTMLElement | null) => {
    if (!target || !focused.current) return;
    focused.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) target.focus();
  };
  const last = index >= pages.length - 1;
  const choice = last && declineLabel !== undefined;
  const page = pages[Math.min(index, pages.length - 1)];
  if (!page) return null;
  const go = (next: number) => {
    focused.current = !!tour.current?.contains(document.activeElement);
    setIndex(Math.max(0, Math.min(pages.length - 1, next)));
  };
  const change = (
    next: boolean,
    details: BasePopoverRoot.ChangeEventDetails,
  ) => {
    if (next) return;
    if (details.reason === "outside-press" || details.reason === "focus-out") {
      details.cancel();
      return;
    }
    // Work goes on around the tour, so Escape closes it only from inside;
    // elsewhere the key stays with what it was meant for.
    if (
      details.reason === "escape-key" &&
      !tour.current?.contains(document.activeElement)
    ) {
      details.cancel();
      details.allowPropagation();
      return;
    }
    onDismiss("dismissed");
  };
  return (
    <PopoverRoot open={open} onOpenChange={change}>
      <PopoverPopup
        anchor={anchor}
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        elevation="overlay"
        initialFocus={false}
        finalFocus={false}
        role="dialog"
        aria-labelledby={labelId}
        // Work goes on around the tour, so it never hides message actions,
        // previews or tips the way an interactive popup does.
        data-overlay-ambient=""
        style={{ translate: `${offset.x}px ${offset.y}px` }}
        onPointerDown={grab}
        onPointerMove={move}
        onPointerUp={release}
        onPointerCancel={release}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") go(index + 1);
          if (event.key === "ArrowLeft") go(index - 1);
        }}
      >
        <div
          ref={tour}
          data-buzz-ui=""
          className="buzz-tour"
          data-pictureless={page.visual == null ? "" : undefined}
        >
          <span id={labelId} className="sr-only">
            {label}
          </span>
          {choice && pages.length === 1 && <OpeningAnnouncement page={page} />}
          {page.visual != null && (
            <div
              className="buzz-tour-stage"
              data-backdrop={backdrop ? "" : undefined}
              aria-hidden="true"
            >
              {/* The backdrop sits outside the per-page key, so it plays on
                through page changes instead of restarting. */}
              {backdrop && (
                <video
                  className="buzz-tour-backdrop"
                  src={backdrop.src}
                  poster={backdrop.poster}
                  autoPlay={!reducedMotion}
                  loop
                  muted
                  playsInline
                  disablePictureInPicture
                  preload={reducedMotion ? "none" : "auto"}
                  tabIndex={-1}
                />
              )}
              {/* A fresh scene per page restarts its loop, so the fade stays in
                step with the motion instead of carrying over mid-loop. */}
              <div key={page.id} className="buzz-tour-visual">
                {page.visual}
              </div>
            </div>
          )}
          <span className="buzz-tour-close">
            {/* Over the backdrop video, Close takes the glass used over media
                so it reads on any frame. */}
            <IconButton
              aria-label="Close"
              icon={<XIcon />}
              variant={backdrop && page.visual != null ? "media" : "ghost"}
              size="xs"
              onClick={() => onDismiss("dismissed")}
            />
          </span>
          {/* The page change is announced through the title and step count.
              A question reached by Next takes focus instead, which reads it
              once; one that is the only page is announced as it opens. */}
          <div
            ref={choice ? forward : undefined}
            className="buzz-tour-copy"
            aria-live={choice ? "off" : "polite"}
            tabIndex={choice ? -1 : undefined}
          >
            <PopoverTitle>{page.title}</PopoverTitle>
            {page.description != null && (
              <PopoverDescription>{page.description}</PopoverDescription>
            )}
            <span className="sr-only">
              Step {index + 1} of {pages.length}
            </span>
          </div>
          {/* A choice is the last page's answer, not a step, so it sits with
              the question and the footer keeps Back meaning back. */}
          {choice && (
            <div className="buzz-tour-choice">
              <Button
                variant="subtle"
                size="sm"
                onClick={() => onDismiss("declined")}
              >
                {declineLabel}
              </Button>
              <Button
                variant="prominent"
                size="sm"
                onClick={() => onDismiss("finished")}
              >
                {finishLabel}
              </Button>
            </div>
          )}
          {/* A one-page choice has no steps to count or go back to. */}
          {!(choice && pages.length === 1) && (
            <div className="buzz-tour-footer">
              {pages.length > 1 ? (
                <span className="buzz-tour-dots" aria-hidden="true">
                  {pages.map((item, position) => (
                    <span
                      key={item.id}
                      className="buzz-tour-dot"
                      data-active={position === index ? "" : undefined}
                    />
                  ))}
                </span>
              ) : (
                <span />
              )}
              <span className="buzz-tour-actions">
                {index > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => go(index - 1)}
                  >
                    Back
                  </Button>
                )}
                {!choice && (
                  <Button
                    ref={forward}
                    variant="prominent"
                    size="sm"
                    onClick={() =>
                      last ? onDismiss("finished") : go(index + 1)
                    }
                  >
                    {last ? finishLabel : "Next"}
                  </Button>
                )}
              </span>
            </div>
          )}
        </div>
      </PopoverPopup>
    </PopoverRoot>
  );
}
