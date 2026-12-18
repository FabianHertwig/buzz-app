import { useCallback, useEffect, useRef, type RefObject } from "react";
import { telemetryEmitter, type TelemetryEmitter } from "./emitter";
import type {
  ThreadOpenMode,
  ThreadRenderer,
  ThreadTelemetryEvent,
} from "./thread-events";

// Two 60 Hz frames plus 1 ms tolerance for coarsened WebKit timestamps.
const TWO_FRAMES_60HZ_MS = (2 * 1000) / 60 + 1;
const IDLE_SETTLE_MS = 200;
const START_TIMEOUT_MS = 250;
const MIN_MOVING_FRAMES = 3;
const MIN_SCROLL_DISTANCE_PX = 100;

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  ] as number;
}

function defaultAfterPaint(callback: () => void): () => void {
  if (typeof requestAnimationFrame !== "function") {
    callback();
    return () => {};
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  // rAF runs before the frame paints; a macrotask queued inside it runs after.
  const frame = requestAnimationFrame(() => {
    timer = setTimeout(callback, 0);
  });
  return () => {
    cancelAnimationFrame(frame);
    if (timer !== undefined) clearTimeout(timer);
  };
}

export type ThreadMetricsSnapshot = Readonly<{
  community?: string | undefined;
  renderer: ThreadRenderer;
  loadedReplies: number;
  topLevelItems: number;
}>;

type ScrollTrackerOptions = {
  getSnapshot: () => ThreadMetricsSnapshot;
  emitter?: TelemetryEmitter<{ thread: ThreadTelemetryEvent }>;
  now?: () => number;
  requestFrame?: (cb: (timestamp: number) => void) => number;
  cancelFrame?: (id: number) => void;
  isHidden?: () => boolean;
  idleMs?: number;
  startTimeoutMs?: number;
  minMovingFrames?: number;
  minDistancePx?: number;
};

/** Samples rAF pacing only during active user-initiated thread scrolls.
 * Zero listeners or frame callbacks run at rest or without a subscriber. */
export function createThreadScrollTracker({
  getSnapshot,
  emitter = telemetryEmitter,
  now = () => performance.now(),
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
  isHidden = () => typeof document !== "undefined" && document.hidden,
  idleMs = IDLE_SETTLE_MS,
  startTimeoutMs = START_TIMEOUT_MS,
  minMovingFrames = MIN_MOVING_FRAMES,
  minDistancePx = MIN_SCROLL_DISTANCE_PX,
}: ScrollTrackerOptions) {
  let active:
    | {
        element: HTMLElement;
        emit: (event: ThreadTelemetryEvent) => void;
        community: string;
        renderer: ThreadRenderer;
        initialReplies: number;
        maxReplies: number;
        maxTopLevel: number;
        startedAt: number;
        lastFrameAt: number;
        lastScrollTop: number;
        firstMoveAt: number;
        lastMoveAt: number;
        movingFrames: number;
        distancePx: number;
        gaps: number[];
        tailGaps: number[];
        rafId: number | undefined;
        detachAbort: () => void;
      }
    | undefined;

  const stop = () => {
    const current = active;
    if (!current) return;
    active = undefined;
    if (current.rafId !== undefined) cancelFrame(current.rafId);
    current.detachAbort();
  };

  const finish = () => {
    const current = active;
    if (!current) return;
    stop();
    if (
      current.movingFrames < minMovingFrames ||
      current.distancePx < minDistancePx ||
      !current.firstMoveAt
    )
      return;
    // Retain one trailing interval after the last moving frame, matching the
    // native analyzer, and drop the remaining idle tail.
    const gaps = current.tailGaps.length
      ? [...current.gaps, current.tailGaps[0] as number]
      : current.gaps;
    if (!gaps.length) return;
    const latest = getSnapshot();
    const loadedReplies = Math.max(current.maxReplies, latest.loadedReplies);
    const topLevelItems = Math.max(current.maxTopLevel, latest.topLevelItems);
    const mountedRows =
      current.element.querySelectorAll("[data-message-id]").length;
    current.emit({
      version: 1,
      type: "threadScroll",
      community: current.community,
      renderer: current.renderer,
      activeMs: Math.max(
        0,
        Math.round(current.lastMoveAt - current.firstMoveAt),
      ),
      frameCount: gaps.length,
      scrollDistancePx: Math.round(current.distancePx),
      rafP95GapMs: Math.round(percentile(gaps, 95) * 10) / 10,
      rafMaxGapMs: Math.round(Math.max(...gaps) * 10) / 10,
      gapsOver34Ms: gaps.filter((gap) => gap > TWO_FRAMES_60HZ_MS).length,
      gapsOver50Ms: gaps.filter((gap) => gap > 50).length,
      gapsOver100Ms: gaps.filter((gap) => gap > 100).length,
      loadedReplies,
      topLevelItems,
      mountedRows,
      pagedDuringGesture: loadedReplies > current.initialReplies,
    });
  };

  const tick = (frameAt: number) => {
    const current = active;
    if (!current) return;
    current.rafId = undefined;
    if (isHidden() || !current.element.isConnected) {
      stop();
      return;
    }
    const gap = Math.max(0, frameAt - current.lastFrameAt);
    current.lastFrameAt = frameAt;
    const top = current.element.scrollTop;
    const delta = Math.abs(top - current.lastScrollTop);
    const snapshot = getSnapshot();
    current.maxReplies = Math.max(current.maxReplies, snapshot.loadedReplies);
    current.maxTopLevel = Math.max(current.maxTopLevel, snapshot.topLevelItems);

    if (delta > 0) {
      if (!current.firstMoveAt) {
        current.firstMoveAt = frameAt;
      } else {
        if (current.tailGaps.length) {
          current.gaps.push(...current.tailGaps);
          current.tailGaps.length = 0;
        }
        current.gaps.push(gap);
      }
      current.movingFrames++;
      current.distancePx += delta;
      current.lastScrollTop = top;
      current.lastMoveAt = frameAt;
    } else if (current.firstMoveAt) {
      current.tailGaps.push(gap);
      if (frameAt - current.lastMoveAt >= idleMs) {
        finish();
        return;
      }
    } else if (frameAt - current.startedAt >= startTimeoutMs) {
      stop();
      return;
    }

    current.rafId = requestFrame(tick);
  };

  return {
    onUserInput(element: HTMLElement | null) {
      if (!element?.isConnected || isHidden()) return;
      if (element.hasAttribute("data-positioning")) return;
      if (active?.element === element) return;
      if (active) stop();
      const snapshot = getSnapshot();
      if (!snapshot.community) return;
      const emit = emitter.capture("thread", snapshot.community);
      if (!emit) return;
      if (typeof requestFrame !== "function") return;

      const onVisibility = () => {
        if (isHidden()) stop();
      };
      const onBlur = () => stop();
      if (typeof document !== "undefined")
        document.addEventListener("visibilitychange", onVisibility);
      if (typeof window !== "undefined")
        window.addEventListener("blur", onBlur);

      const startedAt = now();
      active = {
        element,
        emit,
        community: snapshot.community,
        renderer: snapshot.renderer,
        initialReplies: snapshot.loadedReplies,
        maxReplies: snapshot.loadedReplies,
        maxTopLevel: snapshot.topLevelItems,
        startedAt,
        lastFrameAt: startedAt,
        lastScrollTop: element.scrollTop,
        firstMoveAt: 0,
        lastMoveAt: 0,
        movingFrames: 0,
        distancePx: 0,
        gaps: [],
        tailGaps: [],
        rafId: undefined,
        detachAbort: () => {
          if (typeof document !== "undefined")
            document.removeEventListener("visibilitychange", onVisibility);
          if (typeof window !== "undefined")
            window.removeEventListener("blur", onBlur);
        },
      };
      active.rafId = requestFrame(tick);
    },
    abort: stop,
  };
}

export type UseThreadTelemetryOptions = {
  scroller: RefObject<HTMLElement | null>;
  community: string | undefined;
  renderer: ThreadRenderer;
  active: boolean;
  positioned: boolean;
  openMode: ThreadOpenMode;
  resumed: boolean;
  loadedReplies: number;
  topLevelItems: number;
  mountAt: RefObject<number | undefined>;
  dataAt: RefObject<number | undefined>;
  emitter?: TelemetryEmitter<{ thread: ThreadTelemetryEvent }>;
  now?: () => number;
  afterPaint?: (cb: () => void) => () => void;
};

/** Emits opt-in `threadOpen` and `threadScroll` telemetry for a mounted thread. */
export function useThreadTelemetry({
  scroller,
  community,
  renderer,
  active,
  positioned,
  openMode,
  resumed,
  loadedReplies,
  topLevelItems,
  mountAt,
  dataAt,
  emitter = telemetryEmitter,
  now = () => performance.now(),
  afterPaint = defaultAfterPaint,
}: UseThreadTelemetryOptions) {
  const latest = useRef({
    community,
    renderer,
    loadedReplies,
    topLevelItems,
    openMode,
    resumed,
  });
  latest.current = {
    community,
    renderer,
    loadedReplies,
    topLevelItems,
    openMode,
    resumed,
  };

  const openRecorded = useRef(false);
  const startedInactive = useRef(
    !active || (typeof document !== "undefined" && document.hidden),
  );
  if (
    !positioned &&
    (!active || (typeof document !== "undefined" && document.hidden))
  ) {
    startedInactive.current = true;
  }

  useEffect(() => {
    if (openRecorded.current || !positioned) return;
    openRecorded.current = true;
    if (startedInactive.current || !active) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const currentCommunity = latest.current.community;
    if (!currentCommunity) return;
    const emit = emitter.capture("thread", currentCommunity);
    if (!emit) return;
    const mountedAt = mountAt.current ?? now();
    const readyAt = Math.max(mountedAt, dataAt.current ?? mountedAt);
    return afterPaint(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      const element = scroller.current;
      if (!element?.isConnected) return;
      const paintedAt = now();
      emit({
        version: 1,
        type: "threadOpen",
        community: currentCommunity,
        renderer: latest.current.renderer,
        openMode: latest.current.openMode,
        resumed: latest.current.resumed,
        renderToPaintMs: Math.max(0, Math.round(paintedAt - readyAt)),
        mountToPaintMs: Math.max(0, Math.round(paintedAt - mountedAt)),
        loadedReplies: latest.current.loadedReplies,
        topLevelItems: latest.current.topLevelItems,
        mountedRows: element.querySelectorAll("[data-message-id]").length,
      });
    });
  }, [positioned, active, scroller, mountAt, dataAt, emitter, now, afterPaint]);

  const trackerRef = useRef<
    ReturnType<typeof createThreadScrollTracker> | undefined
  >(undefined);
  if (!trackerRef.current) {
    trackerRef.current = createThreadScrollTracker({
      getSnapshot: () => latest.current,
      emitter,
      now,
    });
  }

  useEffect(() => {
    const tracker = trackerRef.current;
    return () => tracker?.abort();
  }, []);

  return useCallback(() => {
    trackerRef.current?.onUserInput(scroller.current);
  }, [scroller]);
}
