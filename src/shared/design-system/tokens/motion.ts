/**
 * Motion presets: the one list of how things move. Each is named for the
 * situation it suits, then the size of what moves, so the choice reads the same
 * here, in DESIGN.md and at the call site.
 *
 * CSS reads each preset as `var(--motion-…)`, a `transition` duration and
 * easing declared in `styles/tokens.css`; `motion.test.ts` fails if the two
 * drift, and the variables are instant with reduced motion. Motion code passes
 * `transition`, and like any Motion animation here skips it when
 * `useReducedMotion()` is true.
 */
export const MOTION_PRESETS = {
  edgeSmall: {
    variable: "--motion-edge-small",
    transition: { duration: 0.4, ease: [0.23, 1, 0.32, 1] },
    bounces: false,
    use: "A note, row or menu sliding into place against an edge or beside content. It covers most of the distance in about 150ms, then settles softly, without a bounce that would nudge its neighbours.",
  },
  leavingSmall: {
    variable: "--motion-leaving-small",
    transition: { duration: 0.22, ease: [0.645, 0.045, 0.355, 1] },
    bounces: false,
    use: "A note, row or menu going away. Quicker than its entrance, but eased at both ends so the exit is seen rather than a blink.",
  },
} as const satisfies Record<
  string,
  {
    variable: `--motion-${string}`;
    transition: {
      duration: number;
      ease: readonly [number, number, number, number];
    };
    bounces: boolean;
    use: string;
  }
>;

export type MotionPreset = keyof typeof MOTION_PRESETS;

/** Milliseconds a preset runs for here and now, for a fallback timer or a
 * measured wait: 0 with reduced motion, as the CSS variables are. */
export function motionMs(preset: MotionPreset) {
  if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
    return 0;
  return MOTION_PRESETS[preset].transition.duration * 1000;
}
