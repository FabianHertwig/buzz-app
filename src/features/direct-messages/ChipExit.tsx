import { motion, useIsPresent, useReducedMotion } from "motion/react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** A motion token's value, for animations scripted outside CSS. */
function motionToken(node: Element, name: string) {
  return getComputedStyle(node).getPropertyValue(name).trim();
}

/** A cubic-bezier() token as motion's control points. */
function bezier(value: string) {
  const points = value
    .match(/cubic-bezier\(([^)]+)\)/)?.[1]
    ?.split(",")
    .map(Number);
  return points?.length === 4 && points.every(Number.isFinite)
    ? (points as [number, number, number, number])
    : undefined;
}

/** Wraps a chip in a wrapping row so that, inside AnimatePresence, it leaves
 * by fading while its width closes, and what follows slides over on the same
 * curve. Once removed it takes no clicks and leaves the Tab order. Arrivals
 * are not animated. */
export function ChipExit({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const element = useRef<HTMLSpanElement>(null);
  const [motionValues, setMotionValues] = useState({
    gap: 0,
    duration: 0.22,
    ease: undefined as [number, number, number, number] | undefined,
  });
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const row = node.parentElement;
    setMotionValues({
      gap: row ? Number.parseFloat(getComputedStyle(row).columnGap) || 0 : 0,
      duration:
        (Number.parseFloat(motionToken(node, "--duration-settle")) || 220) /
        1000,
      ease: bezier(motionToken(node, "--easing-settle")),
    });
  }, []);
  return (
    <motion.span
      ref={element}
      // Clipping only while leaving keeps the focus ring visible until then.
      style={{
        display: "inline-flex",
        minWidth: 0,
        overflow: present ? "visible" : "clip",
      }}
      inert={!present}
      exit={{
        opacity: 0,
        width: 0,
        // The row's gap closes with the chip, so nothing is left behind.
        marginInlineEnd: -motionValues.gap,
        transition: reduced
          ? { duration: 0 }
          : {
              duration: motionValues.duration,
              ...(motionValues.ease && { ease: motionValues.ease }),
            },
      }}
    >
      {children}
    </motion.span>
  );
}
