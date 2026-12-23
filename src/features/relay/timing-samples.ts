import { freezeArray } from "../../shared/freeze-array";

const MAX_SAMPLES = 200;
/** Samples come in bursts (a fold per channel): one signal per window. */
const NOTIFY_MS = 2_000;

const perfNow = () =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

/** Rolling durations for shadow diagnostics. A disabled sampler reads no
 * clock and keeps nothing. Listeners hear of new samples later, coalesced,
 * never inside the work being timed. */
export function createTimingSamples(
  enabled: boolean,
  notify: (listener: () => void) => void = (listener) => listener(),
) {
  const samples: number[] = [];
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    /** A start mark, or undefined when disabled. */
    start: (): number | undefined => (enabled ? perfNow() : undefined),
    /** Milliseconds since `start`, to 0.01 ms. */
    since: (start: number | undefined): number | undefined =>
      start === undefined
        ? undefined
        : Math.round(Math.max(0, perfNow() - start) * 100) / 100,
    add(ms: number | undefined) {
      if (ms === undefined) return;
      samples.push(ms);
      if (samples.length > MAX_SAMPLES) samples.shift();
      if (listeners.size && timer === undefined)
        timer = setTimeout(() => {
          timer = undefined;
          for (const listener of [...listeners]) notify(listener);
        }, NOTIFY_MS);
    },
    samples: () => freezeArray([...samples]),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      listeners.clear();
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

export type TimingSamples = ReturnType<typeof createTimingSamples>;
