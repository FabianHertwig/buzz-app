import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import styles from "./TypingDots.module.css";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

const pulse: Keyframe[] = [
  { opacity: 0.35, easing: "ease-in-out" },
  { opacity: 1, easing: "ease-in-out" },
  { opacity: 0.35 },
];

const timing = {
  // Rests at the breath's dim level, so waiting → working rises instead of flashing.
  working: { duration: 1400, stagger: 200, fill: "backwards" },
  waiting: { duration: 2400, stagger: 0, fill: "none" },
} as const;

function subscribeReducedMotion(onChange: () => void) {
  const query = window.matchMedia?.(REDUCED_MOTION);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
}

const prefersReducedMotion = () =>
  !!window.matchMedia?.(REDUCED_MOTION).matches;

/**
 * Shared activity motion. Callers own receipt/work evidence and accessible labels.
 *
 * The pulse runs through the Web Animations API: an infinite CSS animation
 * dispatches `animationiteration` every cycle, which wakes the main thread once
 * per dot per iteration, however many indicators are on screen.
 */
export function TypingDots({
  state = "working",
  size = "default",
}: {
  state?: "waiting" | "working";
  size?: "default" | "small" | "message";
}) {
  const root = useRef<HTMLSpanElement>(null);
  const reduced = useSyncExternalStore(
    subscribeReducedMotion,
    prefersReducedMotion,
  );

  useLayoutEffect(() => {
    const dots = root.current?.children;
    if (reduced || !dots || typeof dots[0]?.animate !== "function") return;
    const { duration, stagger, fill } = timing[state];
    const animations = Array.from(dots, (dot, index) =>
      dot.animate(pulse, {
        duration,
        delay: index * stagger,
        fill,
        iterations: Number.POSITIVE_INFINITY,
      }),
    );
    return () => {
      for (const animation of animations) animation.cancel();
    };
  }, [reduced, state]);

  return (
    <span
      ref={root}
      className={styles.dots}
      data-state={state}
      data-size={size}
      aria-hidden="true"
    >
      <span />
      <span />
      <span />
    </span>
  );
}
