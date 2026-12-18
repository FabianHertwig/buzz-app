// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createTelemetryEmitter } from "./emitter";
import {
  createThreadScrollTracker,
  useThreadTelemetry,
  type ThreadMetricsSnapshot,
} from "./thread";
import type { ThreadTelemetryEvent } from "./thread-events";

const COMMUNITY = "https://relay.example.org";
const OTHER_COMMUNITY = "https://other.example.org";

function makeScroller(mountedRows: number) {
  const scroller = document.createElement("section");
  for (let i = 0; i < mountedRows; i++) {
    const row = document.createElement("div");
    row.dataset.messageId = `m-${i}`;
    scroller.appendChild(row);
  }
  document.body.appendChild(scroller);
  return scroller;
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("records rAF cadence, hitches, paging, and mounted rows for an active thread scroll", () => {
  const emitter = createTelemetryEmitter<{ thread: ThreadTelemetryEvent }>();
  const events: ThreadTelemetryEvent[] = [];
  emitter.subscribe("thread", (event) => events.push(event), {
    communities: [COMMUNITY],
  });

  const scroller = makeScroller(12);
  let clock = 1000;
  let nextFrameId = 1;
  const frames = new Map<number, (t: number) => void>();
  const snapshot: { current: ThreadMetricsSnapshot } = {
    current: {
      community: COMMUNITY,
      renderer: "full",
      loadedReplies: 120,
      topLevelItems: 100,
    },
  };

  const tracker = createThreadScrollTracker({
    getSnapshot: () => snapshot.current,
    emitter,
    now: () => clock,
    requestFrame: (cb) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      frames.delete(id);
    },
    isHidden: () => false,
  });

  const step = (deltaMs: number, scrollTop: number) => {
    clock += deltaMs;
    scroller.scrollTop = scrollTop;
    const next = frames.entries().next().value;
    expect(next).toBeDefined();
    if (!next) return;
    const [id, cb] = next;
    frames.delete(id);
    cb(clock);
  };

  scroller.scrollTop = 2000;
  tracker.onUserInput(scroller);
  expect(frames.size).toBe(1);

  step(16, 1900); // first moving frame (starts gesture clock)
  step(16, 1750);
  step(60, 1550); // >50ms hitch
  step(120, 1550); // stationary stall mid-gesture (retained when motion resumes)
  snapshot.current = {
    ...snapshot.current,
    loadedReplies: 170,
    topLevelItems: 150,
  };
  step(18, 1300); // resumes after stall + older page loaded
  step(16, 1300); // trailing frame retained
  step(210, 1300); // crosses 200ms idle settle -> emits and stops rAF

  expect(frames.size).toBe(0);
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    version: 1,
    type: "threadScroll",
    community: COMMUNITY,
    renderer: "full",
    activeMs: 214,
    frameCount: 5,
    scrollDistancePx: 700,
    rafP95GapMs: 120,
    rafMaxGapMs: 120,
    gapsOver34Ms: 2,
    gapsOver50Ms: 2,
    gapsOver100Ms: 1,
    loadedReplies: 170,
    topLevelItems: 150,
    mountedRows: 12,
    pagedDuringGesture: true,
  });
});

it("stays inert without a matching subscriber and aborts cleanly when hidden", () => {
  const emitter = createTelemetryEmitter<{ thread: ThreadTelemetryEvent }>();
  const events: ThreadTelemetryEvent[] = [];
  const requestFrame = vi.fn(() => 1);
  const cancelFrame = vi.fn();
  const scroller = makeScroller(5);
  let hidden = false;

  const tracker = createThreadScrollTracker({
    getSnapshot: () => ({
      community: COMMUNITY,
      renderer: "virtualized",
      loadedReplies: 80,
      topLevelItems: 75,
    }),
    emitter,
    now: () => 100,
    requestFrame,
    cancelFrame,
    isHidden: () => hidden,
  });

  // No subscriber -> never schedules rAF.
  tracker.onUserInput(scroller);
  expect(requestFrame).not.toHaveBeenCalled();

  // Different community -> still inert.
  emitter.subscribe("thread", (event) => events.push(event), {
    communities: [OTHER_COMMUNITY],
  });
  tracker.onUserInput(scroller);
  expect(requestFrame).not.toHaveBeenCalled();

  // Matching subscriber -> schedules rAF, then visibilitychange aborts without emitting.
  emitter.subscribe("thread", (event) => events.push(event), {
    communities: [COMMUNITY],
  });
  tracker.onUserInput(scroller);
  expect(requestFrame).toHaveBeenCalledOnce();
  hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  expect(cancelFrame).toHaveBeenCalledWith(1);
  expect(events).toEqual([]);
});

it("emits threadOpen with renderToPaintMs and mountToPaintMs once positioned, skipping inactive mounts", () => {
  const emitter = createTelemetryEmitter<{ thread: ThreadTelemetryEvent }>();
  const events: ThreadTelemetryEvent[] = [];
  emitter.subscribe("thread", (event) => events.push(event), {
    communities: [COMMUNITY],
  });

  let clock = 500;
  let flushPaint: (() => void) | undefined;
  const flush = () => {
    const fn = flushPaint;
    flushPaint = undefined;
    fn?.();
  };
  const afterPaint = (cb: () => void) => {
    flushPaint = cb;
    return () => {
      flushPaint = undefined;
    };
  };

  function Harness({
    active,
    positioned,
    dataReadyAt,
  }: {
    active: boolean;
    positioned: boolean;
    dataReadyAt?: number;
  }) {
    const scroller = useRef<HTMLElement>(null);
    const mountAt = useRef<number | undefined>(undefined);
    mountAt.current ??= clock;
    const dataAt = useRef<number | undefined>(dataReadyAt);
    dataAt.current = dataReadyAt;
    useThreadTelemetry({
      scroller,
      community: COMMUNITY,
      renderer: "full",
      active,
      positioned,
      openMode: "unread",
      resumed: false,
      loadedReplies: 200,
      topLevelItems: 180,
      mountAt,
      dataAt,
      emitter,
      now: () => clock,
      afterPaint,
    });
    return (
      <section ref={scroller}>
        <div data-message-id="a" />
        <div data-message-id="b" />
      </section>
    );
  }

  // Active open: mounts at t=500, data lands at t=750, paints at t=920.
  const first = render(<Harness active positioned={false} />);
  clock = 750;
  first.rerender(<Harness active positioned dataReadyAt={750} />);
  clock = 920;
  flush();

  expect(events).toEqual([
    {
      version: 1,
      type: "threadOpen",
      community: COMMUNITY,
      renderer: "full",
      openMode: "unread",
      resumed: false,
      renderToPaintMs: 170,
      mountToPaintMs: 420,
      loadedReplies: 200,
      topLevelItems: 180,
      mountedRows: 2,
    },
  ]);

  // Background retained tab: starts inactive, later becomes active -> must not emit.
  const background = render(<Harness active={false} positioned={false} />);
  clock = 5000;
  background.rerender(<Harness active positioned dataReadyAt={5000} />);
  expect(flushPaint).toBeUndefined();
  flush();
  expect(events).toHaveLength(1);
});
