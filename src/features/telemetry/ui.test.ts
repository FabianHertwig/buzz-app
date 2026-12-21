import { afterEach, expect, it, vi } from "vitest";
import { createTelemetryEmitter } from "./emitter";
import { createChannelTiming } from "./ui";
import type { UiTimingEvent } from "./ui-events";

type UiTopics = {
  ui: UiTimingEvent;
};

const COMMUNITY = "https://relay.example.org";

afterEach(() => vi.restoreAllMocks());

it("does not start UI observations for excluded communities", () => {
  const emitter = createTelemetryEmitter<UiTopics>();
  const listener = vi.fn();
  emitter.subscribe("ui", listener, { communities: [COMMUNITY] });

  const now = vi.spyOn(performance, "now");
  const timing = createChannelTiming(emitter);
  const owner = {};
  timing.intent(owner, "a", "https://external.example.org", new Event("click"));
  expect(timing.isPending(owner, "a")).toBe(false);
  expect(now).not.toHaveBeenCalled();
  expect(listener).not.toHaveBeenCalled();
});

it("records click and keyboard channel-open UI timings only once visible", () => {
  const emitter = createTelemetryEmitter<UiTopics>();
  const events: UiTimingEvent[] = [];
  emitter.subscribe("ui", (event) => events.push(event), {
    communities: [COMMUNITY],
  });
  const timing = createChannelTiming(emitter);
  const owner = {};

  timing.intent(owner, "alpha", COMMUNITY, new Event("click"));
  expect(timing.isPending(owner, "alpha")).toBe(true);
  // Rows not visible yet -> keeps waiting.
  timing.visible(owner, "alpha", () => false, "ok");
  expect(events).toHaveLength(0);
  expect(timing.isPending(owner, "alpha")).toBe(true);

  timing.visible(owner, "alpha", () => true, "ok");
  expect(timing.isPending(owner, "alpha")).toBe(false);
  expect(events).toEqual([
    expect.objectContaining({
      version: 1,
      type: "uiTiming",
      community: COMMUNITY,
      operation: "channel_open_to_visible_rows",
      outcome: "ok",
    }),
  ]);
});
