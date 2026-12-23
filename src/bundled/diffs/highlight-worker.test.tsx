// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = {
  managerState: "initialized" as "waiting" | "initializing" | "initialized",
  workersFailed: false,
  busyWorkers: 0,
  queuedTasks: 0,
  activeTasks: 0,
  working: true,
};
let listeners: Array<(stats: typeof state) => void> = [];
let onWorkerError: ((error: unknown, worker: unknown) => void) | undefined;
const terminate = vi.fn(() => {
  state.managerState = "waiting";
  state.working = false;
});
const initialize = vi.fn(async () => {
  state.managerState = "initialized";
  state.working = true;
});

vi.mock("@pierre/diffs/worker", () => ({
  WorkerPoolManager: class {
    constructor(poolOptions: {
      onWorkerError?: (error: unknown, worker: unknown) => void;
    }) {
      onWorkerError = poolOptions.onWorkerError;
    }
    isWorkingPool() {
      return state.working;
    }
    getStats() {
      return { ...state };
    }
    initialize() {
      return initialize();
    }
    terminate() {
      terminate();
    }
    subscribeToStatChanges(listener: (stats: typeof state) => void) {
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((entry) => entry !== listener);
      };
    }
  },
}));

vi.mock("@pierre/diffs/worker/worker.js?worker&url", () => ({
  default: "worker.js",
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  listeners = [];
  onWorkerError = undefined;
  terminate.mockClear();
  initialize.mockClear();
  state.managerState = "initialized";
  state.workersFailed = false;
  state.busyWorkers = 0;
  state.queuedTasks = 0;
  state.activeTasks = 0;
  state.working = true;
  vi.stubGlobal("Worker", class {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("does not terminate while a task is queued before the next stat broadcast", async () => {
  const { highlightWorker } = await import("./highlight-worker");
  highlightWorker();
  for (const listener of listeners) listener({ ...state });

  // A task is queued right before the idle timer fires (rAF has not broadcast yet).
  vi.advanceTimersByTime(44_990);
  state.queuedTasks = 1;
  vi.advanceTimersByTime(20);
  expect(terminate).not.toHaveBeenCalled();

  // Once the task completes and stats broadcast, the idle timer terminates it.
  state.queuedTasks = 0;
  for (const listener of listeners) listener({ ...state });
  vi.advanceTimersByTime(45_000);
  expect(terminate).toHaveBeenCalledTimes(1);
});

it("resets the idle timer when a new view acquires the worker", async () => {
  const { highlightWorker } = await import("./highlight-worker");
  highlightWorker();
  for (const listener of listeners) listener({ ...state });

  vi.advanceTimersByTime(44_000);
  highlightWorker();
  vi.advanceTimersByTime(2_000);
  expect(terminate).not.toHaveBeenCalled();

  // Still terminates after a full idle window if no task was submitted.
  vi.advanceTimersByTime(43_000);
  expect(terminate).toHaveBeenCalledTimes(1);
});

it("falls back mounted views to the main thread on worker error", async () => {
  const { highlightWorker, useHighlightWorker } = await import(
    "./highlight-worker"
  );
  function Probe() {
    const worker = useHighlightWorker();
    return <output>{worker ? "worker" : "main"}</output>;
  }
  render(<Probe />);
  expect(screen.getByRole("status").textContent).toBe("worker");

  act(() => {
    onWorkerError?.(new Error("boom"), {});
  });
  expect(screen.getByRole("status").textContent).toBe("main");
  expect(terminate).toHaveBeenCalledTimes(1);
  expect(highlightWorker()).toBeUndefined();
});

it("falls back mounted views when a busy worker wedges past the watchdog", async () => {
  const { useHighlightWorker } = await import("./highlight-worker");
  function Probe() {
    const worker = useHighlightWorker();
    return <output>{worker ? "worker" : "main"}</output>;
  }
  render(<Probe />);
  expect(screen.getByRole("status").textContent).toBe("worker");

  state.activeTasks = 1;
  state.busyWorkers = 1;
  act(() => {
    for (const listener of listeners) listener({ ...state });
    vi.advanceTimersByTime(15_000);
  });
  expect(screen.getByRole("status").textContent).toBe("main");
  expect(terminate).toHaveBeenCalledTimes(1);
});
