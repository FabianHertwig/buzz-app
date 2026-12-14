import { useDndContext } from "@dnd-kit/core";
import { animate } from "motion/mini";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import styles from "./ChannelSidebarRows.module.css";

// Fast Refresh preserves refs; a replaced module must restart the prepared batch.
const animationGeneration = {};

const fadeSeconds = 0.1;
// Generous beside the fade, so only a lost completion ever reaches it.
const fadeDeadlineMs = 500;

type RowPositions = Map<
  HTMLElement,
  { index: number; top: number; left: number }
>;

/** Tiles wrap in a grid, so a row can move across as well as down. */
const inTiles = (node: Element | null | undefined) =>
  !!node?.closest('[data-card-display="icons"]');

/** A motion token's value, for animations scripted outside CSS. */
function motionToken(node: Element, name: string) {
  return getComputedStyle(node).getPropertyValue(name).trim();
}

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(change: () => void) {
  const media = window.matchMedia?.(reducedMotionQuery);
  media?.addEventListener("change", change);
  return () => media?.removeEventListener("change", change);
}
const prefersReducedMotion = () =>
  !!window.matchMedia?.(reducedMotionQuery).matches;

function clearSlide(node: HTMLElement) {
  if (node.style.transform && node.style.transform !== "none")
    node.style.transform = "none";
  if (node.hasAttribute("data-moving")) delete node.dataset.moving;
  if (node.style.zIndex) node.style.zIndex = "";
}

type Props = Record<string, unknown>;
const sameProps = (a: Props, b: Props) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.is(a[key], b[key]))
  );
};

// The inventory builds fresh row elements on every render, so rows compare by
// type, key and props. Rows must render only from props, context and hooks.
const sameElement = (a: ReactElement, b: ReactElement | undefined) =>
  !!b &&
  a.type === b.type &&
  a.key === b.key &&
  sameProps(a.props as Props, b.props as Props);

type ChannelSidebarRowsProps = { children: ReactElement[]; open: boolean };

/** Keep local movement short; fade distant jumps between their endpoints. */
export const ChannelSidebarRows = memo(function ChannelSidebarRows({
  children,
  open,
}: ChannelSidebarRowsProps) {
  const { active } = useDndContext();
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    prefersReducedMotion,
  );
  const animated = open && !active && !reducedMotion;
  const desired = JSON.stringify(children.map((child) => String(child.key)));
  const [order, setOrder] = useState(desired);
  const container = useRef<HTMLDivElement>(null);
  const positions = useRef<RowPositions>(new Map()).current;
  const updateOrder = useCallback(
    (next: string) => {
      // Visibility and text scaling can change geometry without changing indices.
      // Read the live old slots together, immediately before React reorders them.
      for (const [node, position] of positions) {
        position.top = node.offsetTop;
        position.left = node.offsetLeft;
      }
      setOrder(next);
    },
    [positions],
  );
  const [fading, setFading] = useState<ReadonlySet<string>>(() => new Set());
  const target = useRef(desired);
  const pending = useRef(new Set<string>());
  const batchStart = useRef<number | null>(null);
  const generation = useRef(animationGeneration);
  // Before Motion 13.4.4, AnimatePresence initial={false} also blocks the enter
  // of a row that returns after its exit finished, leaving it invisible. Skip
  // only the first render's fade, per row.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
  }, []);
  const ids: string[] = JSON.parse(order);
  const byId = new Map(children.map((child) => [String(child.key), child]));
  const sameMembers =
    ids.length === children.length && ids.every((id) => byId.has(id));
  useLayoutEffect(() => {
    if (
      !animated ||
      !sameMembers ||
      order === desired ||
      generation.current !== animationGeneration
    ) {
      generation.current = animationGeneration;
      target.current = desired;
      pending.current.clear();
      batchStart.current = null;
      if (order !== desired) updateOrder(desired);
      setFading((previous) => (previous.size ? new Set() : previous));
      return;
    }
    if (fading.size) return;
    const now = performance.now();
    batchStart.current ??= now;
    const timer = setTimeout(
      () => {
        batchStart.current = null;
        target.current = desired;
        const next: string[] = JSON.parse(desired);
        const positions = new Map(next.map((id, index) => [id, index]));
        const displayed: string[] = JSON.parse(order);
        // Tiles glide to any slot; list rows fade over long jumps instead.
        const distant = inTiles(container.current)
          ? new Set<string>()
          : new Set(
              displayed.filter(
                (id, index) =>
                  Math.abs((positions.get(id) ?? index) - index) > 2,
              ),
            );
        pending.current = new Set(distant);
        if (distant.size) setFading(distant);
        else updateOrder(desired);
      },
      Math.min(200, Math.max(0, 600 - (now - batchStart.current))),
    );
    return () => clearTimeout(timer);
  }, [animated, desired, fading.size, order, sameMembers, updateOrder]);
  // Finish the prepared batch; subsequent activity gets its own quiet period.
  const finishBatch = useCallback(() => {
    pending.current.clear();
    updateOrder(target.current);
    setFading((previous) => (previous.size ? new Set() : previous));
  }, [updateOrder]);
  const applyOrder = useCallback(
    (id: string) => {
      if (pending.current.delete(id) && !pending.current.size) finishBatch();
    },
    [finishBatch],
  );
  // A fade whose completion never arrives must not leave its rows invisible.
  useEffect(() => {
    if (!fading.size) return;
    const timer = setTimeout(finishBatch, fadeDeadlineMs);
    return () => clearTimeout(timer);
  }, [fading, finishBatch]);
  // Membership changes render immediately, before their old slots can be read.
  // Preserve presence fades, but do not slide from an unverified baseline.
  const rows = sameMembers
    ? ids.flatMap((id) => {
        const child = byId.get(id);
        return child ? [child] : [];
      })
    : children;
  return (
    <div ref={container} className={styles.rows}>
      <AnimatePresence mode="popLayout" presenceAffectsLayout={false}>
        {rows.map((child, index) => (
          <ChannelRow
            key={child.key}
            animated={animated}
            appear={mounted.current}
            slide={animated && sameMembers}
            index={index}
            positions={positions}
            hiding={animated && sameMembers && fading.has(String(child.key))}
            onHidden={applyOrder}
          >
            {child}
          </ChannelRow>
        ))}
      </AnimatePresence>
    </div>
  );
}, sameRows);

function sameRows(
  previous: ChannelSidebarRowsProps,
  next: ChannelSidebarRowsProps,
) {
  return (
    previous.open === next.open &&
    previous.children.length === next.children.length &&
    previous.children.every((row, index) =>
      sameElement(row, next.children[index]),
    )
  );
}

type ChannelRowProps = {
  children: ReactElement;
  animated: boolean;
  appear: boolean;
  slide: boolean;
  index: number;
  positions: RowPositions;
  hiding: boolean;
  onHidden: (id: string) => void;
};

function sameRow(
  { children: a, ...previous }: ChannelRowProps,
  { children: b, ...next }: ChannelRowProps,
) {
  return sameElement(a, b) && sameProps(previous, next);
}

const ChannelRow = memo(
  forwardRef<HTMLDivElement, ChannelRowProps>(function ChannelRow(
    { children, animated, appear, slide, index, positions, hiding, onHidden },
    forwardedRef,
  ) {
    const ref = useRef<HTMLDivElement>(null);
    const playback = useRef<ReturnType<typeof animate> | null>(null);
    const tilePlayback = useRef<Animation | null>(null);
    const present = useIsPresent();
    useImperativeHandle(forwardedRef, () => ref.current as HTMLDivElement);
    useEffect(() => {
      const node = ref.current;
      return () => {
        playback.current?.stop();
        tilePlayback.current?.cancel();
        if (node) positions.delete(node);
        if (node) clearSlide(node);
      };
    }, [positions]);
    useLayoutEffect(() => {
      const node = ref.current;
      if (!node) return;
      const previous = positions.get(node);
      const top = node.offsetTop;
      const left = node.offsetLeft;
      positions.set(node, { index, top, left });
      if (!present || !slide) {
        playback.current?.stop();
        tilePlayback.current?.cancel();
        clearSlide(node);
        return;
      }
      if (!previous || previous.index === index) return;
      if (inTiles(node)) {
        // Every tile glides from its old slot to its new one, together, so the
        // one that moved to the front takes its place as the rest shift over.
        const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform);
        const dx = previous.left - left + matrix.m41;
        const dy = previous.top - top + matrix.m42;
        tilePlayback.current?.cancel();
        if (dx === 0 && dy === 0) return;
        node.dataset.moving = "";
        // The tile moving forward passes over the ones making room.
        node.style.zIndex = previous.index > index ? "2" : "1";
        const glide = node.animate(
          [
            { transform: `translate(${dx}px, ${dy}px)` },
            { transform: "translate(0px, 0px)" },
          ],
          {
            duration:
              Number.parseFloat(motionToken(node, "--duration-glide")) || 400,
            easing: motionToken(node, "--easing-enter") || "ease-out",
          },
        );
        tilePlayback.current = glide;
        glide.onfinish = glide.oncancel = () => {
          if (tilePlayback.current !== glide) return;
          tilePlayback.current = null;
          delete node.dataset.moving;
          node.style.zIndex = "";
        };
        return;
      }
      if (previous.top === top) return;
      const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform);
      const delta = previous.top - top + matrix.m42;
      const rect = node.getBoundingClientRect();
      const visible =
        Math.max(rect.bottom - matrix.m42, rect.bottom + previous.top - top) >
          0 &&
        Math.min(rect.top - matrix.m42, rect.top + previous.top - top) <
          window.innerHeight;
      playback.current?.stop();
      if (!visible || Math.abs(previous.index - index) > 2 || delta === 0) {
        clearSlide(node);
        return;
      }
      // Nearby crossings retain an opaque backing. Distant rows never sweep
      // through their neighbors; their opacity transition owns the hidden swap.
      node.dataset.moving = "";
      node.style.zIndex = delta > 0 ? "2" : "1";
      node.style.transform = `translateY(${delta}px)`;
      const animation = animate(
        node,
        { transform: [`translateY(${delta}px)`, "translateY(0px)"] },
        { duration: 0.14, ease: "easeOut" },
      );
      playback.current = animation;
      void animation.then(() => {
        if (playback.current !== animation) return;
        delete node.dataset.moving;
        node.style.zIndex = "";
      });
    }, [slide, index, present, positions]);
    return (
      <motion.div
        ref={ref}
        className={styles.row}
        data-card-row=""
        initial={appear && { opacity: animated ? 0 : 1 }}
        animate={{ opacity: hiding ? 0 : 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: animated ? fadeSeconds : 0 }}
        onAnimationComplete={() => {
          if (hiding && present) onHidden(String(children.key));
        }}
        inert={!present}
        aria-hidden={!present || undefined}
        data-card-leaving={!present || undefined}
      >
        {children}
      </motion.div>
    );
  }),
  sameRow,
);
