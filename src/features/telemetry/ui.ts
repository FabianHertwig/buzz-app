import { telemetryEmitter, type TelemetryEmitter } from "./emitter";
import type { UiTimingEvent } from "./ui-events";

/** At most the current input intent; no mount fallback, timers or queued events. */
export function createChannelTiming(
  emitter: TelemetryEmitter<{ ui: UiTimingEvent }> = telemetryEmitter,
) {
  let pending:
    | {
        owner: object;
        channel: string;
        community: string;
        started: number;
        trigger: UiTimingEvent["trigger"];
        emit: (event: UiTimingEvent) => void;
      }
    | undefined;
  return {
    intent(owner: object, channel: string, community: string, input?: Event) {
      pending = undefined;
      if (!input || !(input.type === "click" || input.type.startsWith("key")))
        return;
      const emit = emitter.capture("ui", community);
      if (!emit) return;
      const now = performance.now();
      pending = {
        owner,
        channel,
        community,
        emit,
        started:
          Number.isFinite(input.timeStamp) &&
          input.timeStamp >= 0 &&
          input.timeStamp <= now
            ? input.timeStamp
            : now,
        trigger:
          input.type.startsWith("key") ||
          (input.type === "click" && (input as MouseEvent).detail === 0)
            ? "keyboard"
            : "click",
      };
    },
    visible(
      owner: object,
      channel: string,
      hasVisibleRows: () => boolean,
      outcome: UiTimingEvent["outcome"],
    ) {
      const value = pending;
      if (
        !value ||
        value.owner !== owner ||
        value.channel !== channel ||
        (outcome === "ok" && !hasVisibleRows())
      )
        return;
      pending = undefined;
      value.emit({
        version: 1,
        type: "uiTiming",
        community: value.community,
        operation: "channel_open_to_visible_rows",
        trigger: value.trigger,
        durationMs: Math.max(0, Math.round(performance.now() - value.started)),
        outcome,
      });
    },
    isPending(owner: object, channel: string) {
      return pending?.owner === owner && pending.channel === channel;
    },
    cancel(owner: object, channel: string) {
      if (pending?.owner === owner && pending.channel === channel)
        pending = undefined;
    },
  };
}

export const channelTiming = createChannelTiming();
