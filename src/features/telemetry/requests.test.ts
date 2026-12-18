import { afterEach, assert, expect, it, vi } from "vitest";
import { createTelemetryEmitter } from "./emitter";
import type { LivePhaseEvent, RequestEvent } from "./relay-events";
import {
  httpOutcome,
  requestFailure,
  requestOperation,
  startRequest,
} from "./requests";

type RelayTopics = {
  requests: RequestEvent;
  livePhase: LivePhaseEvent;
};

const info = {
  community: "https://relay.example.org",
  operation: "query",
  priority: "foreground",
} as const;

function required<T>(value: T | undefined): T {
  assert.exists(value);
  return value;
}

afterEach(() => vi.restoreAllMocks());

it("does not start request or live-phase observations for excluded communities", () => {
  const emitter = createTelemetryEmitter<RelayTopics>();
  const listener = vi.fn();
  const options = { communities: [info.community] };
  emitter.subscribe("requests", listener, options);
  emitter.subscribe("livePhase", listener, options);

  const now = vi.spyOn(performance, "now");
  expect(
    startRequest(
      { ...info, community: "https://external.example.org" },
      emitter,
    ),
  ).toBeUndefined();
  expect(
    emitter.capture("livePhase", "https://external.example.org"),
  ).toBeUndefined();
  expect(now).not.toHaveBeenCalled();

  required(startRequest(info, emitter)).finish("ok", 128);
  expect(listener).toHaveBeenCalledOnce();
  expect(listener.mock.calls[0]?.[0]).toMatchObject({
    version: 1,
    type: "request",
    community: info.community,
    operation: "query",
    priority: "foreground",
    outcome: "ok",
    bytes: 128,
  });
});

it("classifies HTTP status, failures, and sanitized request operations", () => {
  expect(httpOutcome(200)).toBe("ok");
  expect(httpOutcome(404)).toBe("network");
  expect(httpOutcome(429)).toBe("rate_limited");
  expect(httpOutcome(503)).toBe("http_5xx");

  const abort = new Error("cancelled");
  abort.name = "AbortError";
  const timeout = new Error("slow");
  timeout.name = "TimeoutError";
  expect(requestFailure(abort)).toBe("aborted");
  expect(requestFailure(timeout)).toBe("timeout");
  expect(requestFailure(new Error("offline"))).toBe("network");

  expect(requestOperation("/profiles/search")).toBe("search");
  expect(requestOperation("/query")).toBe("query");
  expect(requestOperation("/events")).toBe("publish");
  expect(requestOperation("/upload")).toBe("media");
  expect(requestOperation("/unknown")).toBe("other");
});
