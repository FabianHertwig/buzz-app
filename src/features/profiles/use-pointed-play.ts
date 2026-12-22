import { useRef, useState, type FocusEvent, type PointerEvent } from "react";
import { useSeenOnScreen } from "../agents/PackedAgentAvatar";
import { newAvatarPlay, type AvatarPlayRequest } from "./avatar-play";

type PointedHandlers = {
  onPointerEnter?: ((event: PointerEvent<never>) => void) | undefined;
  onPointerLeave?: ((event: PointerEvent<never>) => void) | undefined;
  onFocus?: ((event: FocusEvent<never>) => void) | undefined;
  onBlur?: ((event: FocusEvent<never>) => void) | undefined;
};

type LastPlay = {
  opening: string | undefined;
  /** Whether it is the opening play, not one from being pointed at. */
  byItself: boolean;
  play: AvatarPlayRequest | undefined;
};
const opened = (opening: string | undefined): LastPlay => ({
  opening,
  byItself: true,
  play: opening === undefined ? undefined : newAvatarPlay(),
});

/** When an avatar plays: once each time a pointer arrives, or keyboard focus
 * does, fading back as soon as both have left. Focus from a click isn't a
 * visit, so hovering again after one still plays. Touch has no hover, so it
 * never plays one. Pass `opening` where the avatar also plays once by itself:
 * each new value plays it, and undefined doesn't. That play always finishes:
 * pointing or leaving meanwhile changes nothing. Spread the returned handlers
 * on the element, after the props they were given. */
export function usePlayWhilePointedAt<Props extends PointedHandlers>(
  props: Props,
  opening?: string,
) {
  const [last, setLast] = useState(() => opened(opening));
  if (last.opening !== opening) setLast(opened(opening));
  const hovered = useRef(false);
  const focused = useRef(false);
  // Every arrival is a new play, from frame one.
  const arrive = () => {
    const play = newAvatarPlay();
    setLast((last) =>
      last.byItself && last.play && !last.play.over
        ? last
        : { opening: last.opening, byItself: false, play },
    );
  };
  const leave = () => {
    if (!hovered.current && !focused.current)
      setLast((last) => (last.byItself ? last : { ...last, play: undefined }));
  };
  return [
    last.play,
    {
      onPointerEnter(event: PointerEvent<HTMLElement>) {
        props.onPointerEnter?.(event as PointerEvent<never>);
        // Removing a finished play from under a resting pointer makes WebKit
        // report a fresh enter; only a real arrival plays again.
        if (event.pointerType === "touch" || hovered.current) return;
        hovered.current = true;
        arrive();
      },
      onPointerLeave(event: PointerEvent<HTMLElement>) {
        props.onPointerLeave?.(event as PointerEvent<never>);
        hovered.current = false;
        leave();
      },
      onFocus(event: FocusEvent<HTMLElement>) {
        props.onFocus?.(event as FocusEvent<never>);
        const visible = event.target.matches(":focus-visible");
        if (visible === focused.current) return;
        focused.current = visible;
        if (visible) arrive();
        else leave();
      },
      onBlur(event: FocusEvent<HTMLElement>) {
        props.onBlur?.(event as FocusEvent<never>);
        if (event.currentTarget.contains(event.relatedTarget)) return;
        focused.current = false;
        leave();
      },
    },
  ] as const;
}

/** When a large portrait on its own page or panel plays: once when it first
 * shows, not below the fold or under a covering pane, and again each time it
 * is pointed at after that. A new picture counts as opening again. Put the ref and the
 * handlers on the portrait. */
export function usePlayOnOpen<T extends HTMLElement>(
  picture: string | undefined,
) {
  const [ref, seen] = useSeenOnScreen<T>();
  const [play, point] = usePlayWhilePointedAt(
    {},
    seen ? (picture ?? "") : undefined,
  );
  return [ref, play, point] as const;
}
