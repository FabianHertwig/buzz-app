/** UI timing payloads contain no message or channel content. */
export type UiTimingEvent = Readonly<{
  version: 1;
  type: "uiTiming";
  community: string;
  operation: "channel_open_to_visible_rows";
  trigger: "click" | "keyboard";
  durationMs: number;
  outcome: "ok" | "empty" | "error";
}>;

declare module "./events" {
  interface TelemetryTopics {
    ui: UiTimingEvent;
  }
}
