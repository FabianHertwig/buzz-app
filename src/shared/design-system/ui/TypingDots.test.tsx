// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TypingDots } from "./TypingDots";

type Listener = () => void;

let reduced = false;
let listeners: Set<Listener>;
type FakeAnimation = {
  options: KeyframeAnimationOptions;
  playState: AnimationPlayState;
  timeline: AnimationTimeline | null;
  cancel: () => void;
  pause: () => void;
  play: () => void;
};
let running: FakeAnimation[];
let observers: {
  callback: IntersectionObserverCallback;
  targets: Element[];
  disconnected: boolean;
}[];

beforeEach(() => {
  reduced = false;
  listeners = new Set();
  running = [];
  observers = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      entry;
      constructor(callback: IntersectionObserverCallback) {
        this.entry = {
          callback,
          targets: [] as Element[],
          disconnected: false,
        };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.push(target);
      }
      disconnect() {
        this.entry.disconnected = true;
      }
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return reduced;
    },
    addEventListener: (_: string, listener: Listener) =>
      listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) =>
      listeners.delete(listener),
  }));
  Element.prototype.animate = vi.fn(
    (_: Keyframe[], options: KeyframeAnimationOptions) => {
      const animation: FakeAnimation = {
        options,
        playState: "running",
        timeline: document.timeline,
        cancel: vi.fn(() => {
          animation.playState = "idle";
        }),
        pause: () => {
          animation.playState = "paused";
        },
        play: () => {
          animation.playState = "running";
        },
      };
      running.push(animation);
      return animation;
    },
  ) as unknown as typeof Element.prototype.animate;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

it("pulses the three dots in turn while working", () => {
  render(<TypingDots />);
  expect(running.map(({ options }) => options.delay)).toEqual([0, 200, 400]);
  expect(running.every(({ options }) => options.duration === 1400)).toBe(true);
  expect(running.every(({ options }) => options.iterations === Infinity)).toBe(
    true,
  );
});

it("breathes the dots together while waiting", () => {
  render(<TypingDots state="waiting" />);
  expect(running.map(({ options }) => options.delay)).toEqual([0, 0, 0]);
  expect(running.every(({ options }) => options.duration === 2400)).toBe(true);
});

it("restarts when the state changes and stops on unmount", () => {
  const view = render(<TypingDots state="waiting" />);
  const waiting = [...running];
  view.rerender(<TypingDots state="working" />);
  expect(
    waiting.every(({ cancel }) => vi.mocked(cancel).mock.calls.length),
  ).toBe(true);
  expect(running).toHaveLength(6);
  const working = running.slice(3);
  view.unmount();
  expect(
    working.every(({ cancel }) => vi.mocked(cancel).mock.calls.length),
  ).toBe(true);
});

it("stays still under reduced motion, including when the preference changes", () => {
  reduced = true;
  render(<TypingDots />);
  expect(running).toHaveLength(0);
  reduced = false;
  act(() => {
    for (const listener of listeners) listener();
  });
  expect(running).toHaveLength(3);
  reduced = true;
  act(() => {
    for (const listener of listeners) listener();
  });
  expect(
    running.every(({ cancel }) => vi.mocked(cancel).mock.calls.length),
  ).toBe(true);
});

it("pauses while its dots are out of view and resumes when they are seen", () => {
  const view = render(<TypingDots />);
  const [observer] = observers;
  if (!observer) throw new Error("No intersection observer");
  const report = (isIntersecting: boolean) =>
    observer.callback(
      [{ isIntersecting } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
  expect(observer.targets).toEqual([view.container.firstElementChild]);
  report(false);
  expect(running.map(({ playState }) => playState)).toEqual([
    "paused",
    "paused",
    "paused",
  ]);
  report(true);
  expect(running.map(({ playState }) => playState)).toEqual([
    "running",
    "running",
    "running",
  ]);
  view.unmount();
  expect(observer.disconnected).toBe(true);
  // Without a timeline, WebKit can free each animation and its dot.
  expect(running.every(({ timeline }) => timeline === null)).toBe(true);
  // A delivery queued before teardown must not restart released dots.
  report(true);
  expect(running.map(({ playState }) => playState)).toEqual([
    "idle",
    "idle",
    "idle",
  ]);
});

it("keeps pulsing where IntersectionObserver is missing", () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  render(<TypingDots />);
  expect(running.map(({ playState }) => playState)).toEqual([
    "running",
    "running",
    "running",
  ]);
});
