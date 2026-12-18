import { telemetryEmitter, type TelemetryEmitter } from "./emitter.ts";
import type {
  RequestEvent,
  RequestInfo,
  RequestOutcome,
} from "./relay-events.ts";

export function requestFailure(error: unknown): RequestOutcome {
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError"
    ? "timeout"
    : name === "AbortError"
      ? "aborted"
      : "network";
}

export function httpOutcome(status: number): RequestOutcome {
  return status === 429
    ? "rate_limited"
    : status >= 500
      ? "http_5xx"
      : status >= 400
        ? "network"
        : "ok";
}

export function startRequest(
  info: RequestInfo,
  emitter: TelemetryEmitter<{ requests: RequestEvent }> = telemetryEmitter,
) {
  const emit = emitter.capture("requests", info.community);
  if (!emit) return;
  const started = performance.now();
  let finished = false;
  return {
    finish(outcome: RequestOutcome, bytes = 0) {
      if (finished) return;
      finished = true;
      emit({
        ...info,
        version: 1,
        type: "request",
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        bytes,
        outcome,
      });
    },
  };
}

/** No paths, filters, query strings or error text escape in an event. */
export function requestOperation(path: string): RequestInfo["operation"] {
  if (/(?:search)/.test(path)) return "search";
  if (/(?:query|snapshot|channel-activity)$/.test(path)) return "query";
  if (/(?:events|publish)$/.test(path)) return "publish";
  if (/(?:upload|media)/.test(path)) return "media";
  return "other";
}
