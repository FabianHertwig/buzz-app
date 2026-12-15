import { useState, useSyncExternalStore } from "react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import workerUrl from "@pierre/diffs/worker/worker.js?worker&url";

/** How long the worker stays after its last highlight. It holds its own
 * Shiki and grammars, about 70 MB, so it leaves while no diff needs it. */
const WORKER_IDLE_MS = 45_000;

/** How long a busy worker may go without progress before falling back to the
 * main thread. Guards against a wedged worker task in the singleton pool. */
const WORKER_BUSY_MS = 15_000;

let pool: WorkerPoolManager | null | undefined;
let failed = false;
let idle: ReturnType<typeof setTimeout> | undefined;
let busy: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

const isIdle = (stats: ReturnType<WorkerPoolManager["getStats"]>) =>
  stats.managerState === "initialized" &&
  !stats.queuedTasks &&
  !stats.activeTasks &&
  !stats.busyWorkers;

const isBusy = (stats: ReturnType<WorkerPoolManager["getStats"]>) =>
  Boolean(stats.queuedTasks || stats.activeTasks || stats.busyWorkers);

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function currentWorker(): WorkerPoolManager | undefined {
  return failed || !pool ? undefined : pool;
}

function clearTimers() {
  clearTimeout(idle);
  idle = undefined;
  clearTimeout(busy);
  busy = undefined;
}

function failWorker() {
  if (failed) return;
  failed = true;
  clearTimers();
  const current = pool;
  pool = null;
  current?.terminate();
  notify();
}

function scheduleTimers(manager: WorkerPoolManager) {
  if (failed || manager !== pool) return;
  clearTimers();
  const stats = manager.getStats();
  if (stats.workersFailed) {
    failWorker();
    return;
  }
  if (isIdle(stats)) {
    idle = setTimeout(() => {
      idle = undefined;
      // Re-check live stats: stat broadcasts wait for rAF, so a task can be
      // queued right before this timer fires.
      if (!failed && manager === pool && isIdle(manager.getStats()))
        manager.terminate();
    }, WORKER_IDLE_MS);
  } else if (isBusy(stats)) {
    busy = setTimeout(() => {
      busy = undefined;
      if (!failed && manager === pool && isBusy(manager.getStats()))
        failWorker();
    }, WORKER_BUSY_MS);
  }
}

/** The app's one highlighting worker, shared by every diff and code view
 * (@pierre/diffs components read it from `WorkerPoolContext`). Each new view
 * calls this, which starts the worker again after it left. Undefined where
 * workers don't exist, as in tests, or after a worker error; in either case
 * @pierre/diffs highlights on the main thread. */
export function highlightWorker(): WorkerPoolManager | undefined {
  if (failed) return undefined;
  if (pool === undefined) pool = typeof Worker === "undefined" ? null : start();
  if (!pool) return undefined;
  clearTimeout(idle);
  idle = undefined;
  if (!pool.isWorkingPool() && !pool.getStats().workersFailed)
    // Only a worker that left on its own restarts; a failed one stays down.
    pool.initialize().catch(() => {
      if (pool?.getStats().workersFailed) failWorker();
    });
  else scheduleTimers(pool);
  return pool;
}

/** Subscribes a view to the shared highlighting worker, waking it on mount and
 * returning undefined if the worker fails so mounted diffs re-render on the
 * main thread. */
export function useHighlightWorker(): WorkerPoolManager | undefined {
  useState(highlightWorker);
  return useSyncExternalStore(subscribe, currentWorker, () => undefined);
}

function start() {
  const manager = new WorkerPoolManager(
    {
      // One worker: each more costs its own Shiki and grammars.
      poolSize: 1,
      workerFactory: () => new Worker(workerUrl, { type: "module" }),
      onWorkerError: () => failWorker(),
    },
    {
      theme: { light: "pierre-light", dark: "pierre-dark" },
      preferredHighlighter: "shiki-js",
      tokenizeMaxLineLength: 2_000,
    },
  );
  manager.subscribeToStatChanges(() => scheduleTimers(manager));
  return manager;
}
