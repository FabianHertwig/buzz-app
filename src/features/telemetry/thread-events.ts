export type ThreadRenderer = "full" | "virtualized";

export type ThreadOpenMode = "latest" | "unread" | "exact" | "restored";

export type ThreadOpenEvent = Readonly<{
  version: 1;
  type: "threadOpen";
  community: string;
  renderer: ThreadRenderer;
  openMode: ThreadOpenMode;
  resumed: boolean;
  /** From the last store update before positioning (or mount when cached) to after-paint. */
  renderToPaintMs: number;
  /** From thread mount to after-paint, including network or multi-page waits. */
  mountToPaintMs: number;
  loadedReplies: number;
  topLevelItems: number;
  mountedRows: number;
}>;

export type ThreadScrollEvent = Readonly<{
  version: 1;
  type: "threadScroll";
  community: string;
  renderer: ThreadRenderer;
  /** Elapsed time from first moving frame to last moving frame. */
  activeMs: number;
  frameCount: number;
  scrollDistancePx: number;
  rafP95GapMs: number;
  rafMaxGapMs: number;
  /** Frame intervals longer than two 60 Hz frames plus 1 ms tolerance (34.33 ms). */
  gapsOver34Ms: number;
  gapsOver50Ms: number;
  gapsOver100Ms: number;
  loadedReplies: number;
  topLevelItems: number;
  mountedRows: number;
  pagedDuringGesture: boolean;
}>;

export type ThreadTelemetryEvent = ThreadOpenEvent | ThreadScrollEvent;

declare module "./events" {
  interface TelemetryTopics {
    thread: ThreadTelemetryEvent;
  }
}
