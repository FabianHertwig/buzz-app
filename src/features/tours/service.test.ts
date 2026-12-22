import { Context } from "@deepseek-ai/cordis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Seen } from "../seen/service";
import { ToursService, type TourDeclaration } from "./service";

const welcome: TourDeclaration = { key: "buzz.shell/welcome", kind: "welcome" };
const sidebar: TourDeclaration = {
  key: "buzz.channels/sidebar",
  kind: "whats-new",
};
const plugins: TourDeclaration = {
  key: "buzz.plugins/marketplace",
  kind: "whats-new",
  priority: 1,
};

const roots: Context[] = [];

/** One person's Seen on this device, which knows them once `ready`. It
 * outlives app runs, like localStorage. */
function seenFor() {
  const marked = new Set<string>();
  const listeners = new Set<() => void>();
  let ready = true;
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const seen: Seen = {
    has: (key) => (ready ? marked.has(key) : undefined),
    mark(key) {
      if (!ready || marked.has(key)) return;
      marked.add(key);
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    seen,
    marked,
    know(next: boolean) {
      ready = next;
      emit();
    },
  };
}

/** One app run. Every enabled plugin declares its tours as it starts. */
function launch(seen: Seen, created?: string) {
  const root = new Context();
  roots.push(root);
  const tours = new ToursService(root, seen, {
    created: () => created,
    subscribe: () => () => {},
  });
  for (const tour of [welcome, sidebar, plugins]) tours.declare(tour);
  return { tours, quit: () => root.fiber.dispose() };
}

const day = (date: number, hour = 9) =>
  vi.setSystemTime(new Date(2026, 11, date, hour));

beforeEach(() => {
  vi.useFakeTimers();
  day(1);
});

afterEach(async () => {
  for (const root of roots.splice(0)) await root.fiber.dispose();
  vi.useRealTimers();
});

it("gives someone new the welcome tour and never this build's news", async () => {
  const { seen, know } = seenFor();
  // Seen learns the new account a moment after first run creates it.
  know(false);
  const first = launch(seen, "alice");
  first.tours.request(welcome.key);
  know(true);
  vi.advanceTimersByTime(1_000);
  expect(first.tours.current()).toBe(welcome.key);
  first.tours.end(welcome.key);
  await first.quit();
  // The sidebar tour asks for the first time days later, after a restart.
  day(3);
  const later = launch(seen).tours;
  later.request(sidebar.key);
  vi.advanceTimersByTime(1_000);
  expect(later.current()).toBeUndefined();
});

it("gives someone who used Buzz before what's new, and no welcome", () => {
  const { tours } = launch(seenFor().seen);
  tours.request(welcome.key);
  tours.request(sidebar.key);
  vi.advanceTimersByTime(1_000);
  expect(tours.current()).toBe(sidebar.key);
});

it("shows one tour a day, the most important first, and remembers it", () => {
  const { seen, marked } = seenFor();
  const { tours } = launch(seen);
  tours.request(sidebar.key);
  // Tours that ask as the app opens all get a say.
  vi.advanceTimersByTime(500);
  const stop = tours.request(plugins.key);
  vi.advanceTimersByTime(1_000);
  expect(tours.current()).toBe(plugins.key);
  // Withdrawn while it's on screen, it keeps its turn and resumes.
  stop();
  expect(tours.current()).toBeUndefined();
  tours.request(plugins.key);
  expect(tours.current()).toBe(plugins.key);
  tours.end(plugins.key);
  expect(marked.has(plugins.key)).toBe(true);
  vi.advanceTimersByTime(60_000);
  expect(tours.current()).toBeUndefined();
  // Left open overnight, the waiting tour gets the next day's turn.
  day(2, 0);
  vi.advanceTimersByTime(20 * 3_600_000);
  expect(tours.current()).toBe(sidebar.key);
});

it("keeps the day's turn across a restart, and lets it go the next day", async () => {
  const { seen } = seenFor();
  const first = launch(seen);
  first.tours.request(plugins.key);
  vi.advanceTimersByTime(1_000);
  expect(first.tours.current()).toBe(plugins.key);
  // Quit before it was finished, say while a dialog covered it.
  await first.quit();
  const again = launch(seen).tours;
  again.request(sidebar.key);
  again.request(plugins.key);
  expect(again.current()).toBe(plugins.key);
  // Its page is never opened again: the next day another tour can go.
  again.request(plugins.key)();
  day(2, 0);
  vi.advanceTimersByTime(20 * 3_600_000);
  expect(again.current()).toBe(sidebar.key);
});

it("puts Buzz's own tours before other plugins' tours", async () => {
  const { bundledOwner } = await import("../../plugins/provenance");
  const root = new Context();
  roots.push(root);
  const tours = new ToursService(root, seenFor().seen);
  const outside = root.extend({
    pluginOwner: { id: "example.plugin", revision: "one" },
  });
  const bundled = root.extend({
    pluginOwner: bundledOwner({ id: "buzz.channels", revision: "bundled" }),
  });
  await outside
    .plugin((ctx) => {
      ctx.tours?.declare({
        key: "example.plugin/hi",
        kind: "whats-new",
        priority: 9,
      });
    })
    .await();
  await bundled.plugin((ctx) => void ctx.tours?.declare(sidebar)).await();
  tours.request("example.plugin/hi");
  tours.request(sidebar.key);
  vi.advanceTimersByTime(1_000);
  expect(tours.current()).toBe(sidebar.key);
});

it("lets a tour that's showing at 4am finish, and starts no other that day", () => {
  const { tours } = launch(seenFor().seen);
  day(1, 23);
  tours.request(sidebar.key);
  vi.advanceTimersByTime(1_000);
  expect(tours.current()).toBe(sidebar.key);
  // Past midnight is still the same day.
  vi.advanceTimersByTime(2 * 3_600_000);
  tours.request(plugins.key);
  vi.advanceTimersByTime(1_000);
  expect(tours.current()).toBe(sidebar.key);
  // At 4am a new day starts, but the tour on screen stays.
  vi.advanceTimersByTime(3 * 3_600_000);
  expect(tours.current()).toBe(sidebar.key);
  tours.end(sidebar.key);
  vi.advanceTimersByTime(60_000);
  expect(tours.current()).toBeUndefined();
});

describe("a tour with a last day", () => {
  const ending: TourDeclaration = {
    key: "buzz.composer/ending",
    kind: "whats-new",
    lastDay: "2026-12-09",
  };
  const ask = (seen: Seen, tour = ending) => {
    const { tours } = launch(seen);
    tours.declare(tour);
    tours.request(tour.key);
    vi.advanceTimersByTime(1_000);
    return tours;
  };

  it("shows through that day, which ends at 4am", () => {
    day(9);
    expect(ask(seenFor().seen).current()).toBe(ending.key);
    day(10, 3);
    expect(ask(seenFor().seen).current()).toBe(ending.key);
  });

  it("isn't due the day after, and comes back if the date moves", () => {
    const { seen, marked } = seenFor();
    day(10, 4);
    const tours = ask(seen);
    expect(tours.current()).toBeUndefined();
    expect(marked.has(ending.key)).toBe(false);
    // It doesn't hold up a tour that is due.
    tours.request(sidebar.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBe(sidebar.key);
    day(11);
    expect(ask(seen, { ...ending, lastDay: "2026-12-11" }).current()).toBe(
      ending.key,
    );
  });

  it("stays if it's showing as the day passes, until it's answered", () => {
    const { seen } = seenFor();
    day(9, 23);
    const tours = ask(seen);
    vi.advanceTimersByTime(3 * 24 * 3_600_000);
    expect(tours.current()).toBe(ending.key);
    tours.end(ending.key);
    expect(tours.current()).toBeUndefined();
  });

  it("doesn't come back once it's withdrawn after the day passes", () => {
    day(9, 23);
    const { tours } = launch(seenFor().seen);
    tours.declare(ending);
    const stop = tours.request(ending.key);
    vi.advanceTimersByTime(6 * 3_600_000);
    expect(tours.current()).toBe(ending.key);
    stop();
    tours.request(ending.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBeUndefined();
  });

  it("doesn't come back when the computer slept as the day passed", () => {
    day(9, 23);
    const { tours } = launch(seenFor().seen);
    tours.declare(ending);
    const stop = tours.request(ending.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBe(ending.key);
    stop();
    // The clock moves on without the 4am timer firing.
    day(10);
    tours.request(ending.key);
    expect(tours.current()).toBeUndefined();
    // It doesn't use up the new day's turn either.
    tours.request(sidebar.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBe(sidebar.key);
  });

  it("goes if it was given a turn but isn't showing as the day passes", () => {
    day(9, 23);
    const { tours } = launch(seenFor().seen);
    tours.declare(ending);
    const stop = tours.request(ending.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBe(ending.key);
    stop();
    vi.advanceTimersByTime(6 * 3_600_000);
    tours.request(ending.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBeUndefined();
  });

  it("leaves a tour without one alone", () => {
    vi.setSystemTime(new Date(2036, 0, 1, 9));
    expect(ask(seenFor().seen, sidebar).current()).toBe(sidebar.key);
  });
});

describe("an immediate tour", () => {
  const reply: TourDeclaration = {
    key: "buzz.composer/reply",
    kind: "whats-new",
    immediate: true,
  };
  const start = (seen = seenFor(), tour = reply, created?: string) => {
    const { tours } = launch(seen.seen, created);
    tours.declare(tour);
    return { tours, marked: seen.marked };
  };

  it("shows as it asks, even once another has had the day's turn", () => {
    const { tours } = start();
    tours.request(sidebar.key);
    vi.advanceTimersByTime(1_000);
    tours.end(sidebar.key);
    tours.request(reply.key);
    expect(tours.current()).toBe(reply.key);
  });

  it("leaves the day's turn for a tour that takes one", () => {
    const { tours, marked } = start();
    tours.request(reply.key);
    vi.advanceTimersByTime(60_000);
    expect([...marked]).toEqual([]);
    tours.end(reply.key);
    tours.request(sidebar.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBe(sidebar.key);
  });

  it.each(["answered", "withdrawn"])(
    "puts an open tour aside until it's %s",
    (how) => {
      const { tours } = start();
      tours.request(sidebar.key);
      vi.advanceTimersByTime(1_000);
      expect(tours.current()).toBe(sidebar.key);
      const changes = vi.fn();
      tours.subscribe(changes);
      const stop = tours.request(reply.key);
      expect(tours.current()).toBe(reply.key);
      if (how === "answered") tours.end(reply.key);
      stop();
      expect(tours.current()).toBe(sidebar.key);
      expect(changes).toHaveBeenCalledTimes(2);
    },
  );

  it("brings back an open tour whose last day passed while it was aside", () => {
    day(9, 23);
    const { tours } = start();
    const ending = { ...sidebar, key: "buzz.test/end", lastDay: "2026-12-09" };
    tours.declare(ending);
    tours.request(ending.key);
    vi.advanceTimersByTime(1_000);
    tours.request(reply.key);
    vi.advanceTimersByTime(24 * 3_600_000);
    expect(tours.current()).toBe(reply.key);
    tours.end(reply.key);
    expect(tours.current()).toBe(ending.key);
  });

  it("isn't moved by another immediate tour", () => {
    const { tours } = start();
    const second = { ...reply, key: "buzz.composer/second" };
    tours.declare(second);
    tours.request(second.key);
    tours.request(reply.key);
    expect(tours.current()).toBe(second.key);
  });

  it("takes a turn like any other when it's from another plugin", async () => {
    const root = new Context();
    roots.push(root);
    const tours = new ToursService(root, seenFor().seen);
    tours.declare(sidebar);
    await root
      .extend({ pluginOwner: { id: "example.plugin", revision: "one" } })
      .plugin((ctx) => void ctx.tours?.declare(reply))
      .await();
    tours.request(reply.key);
    tours.request(sidebar.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBe(sidebar.key);
    tours.end(sidebar.key);
    vi.advanceTimersByTime(1_000);
    expect(tours.current()).toBeUndefined();
    day(2);
    vi.advanceTimersByTime(24 * 3_600_000);
    expect(tours.current()).toBe(reply.key);
  });

  it("doesn't show after its last day, or for someone new to Buzz", () => {
    day(10);
    const late = start(undefined, { ...reply, lastDay: "2026-12-09" }).tours;
    late.request(reply.key);
    expect(late.current()).toBeUndefined();
    const fresh = start(undefined, reply, "alice").tours;
    fresh.request(reply.key);
    expect(fresh.current()).toBeUndefined();
  });
});

it("turns the day over at 4:00 on the clock when clocks spring forward", () => {
  // 2026-03-08 is spring-forward day in New York.
  vi.stubEnv("TZ", "America/New_York");
  const { tours } = launch(seenFor().seen);
  vi.setSystemTime(new Date(2026, 2, 7, 23));
  tours.request(sidebar.key);
  vi.advanceTimersByTime(1_000);
  expect(tours.current()).toBe(sidebar.key);
  tours.end(sidebar.key);
  tours.request(plugins.key);
  // The turnover fires once at 4:00, not again and again until 5:00, which
  // fake timers would abort.
  vi.advanceTimersByTime(6 * 3_600_000);
  expect(tours.current()).toBe(plugins.key);
  vi.unstubAllEnvs();
});
