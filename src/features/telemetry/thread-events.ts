export type ThreadRenderer = "full" | "virtualized";

export type ThreadOpenMode = "latest" | "unread" | "exact" | "restored";

export type ThreadOpenEvent = Readonly<{
  version: 1;
  type: "threadOpen";
  community: string;
  renderer: ThreadRenderer;
  openMode: ThreadOpenMode;
  resumed: boolean;
  /** Includes any relay wait from reader mount until its first positioned content. */
  mountToPositionedMs: number;
  loadedReplies: number;
}>;

declare module "./events" {
  interface TelemetryTopics {
    thread: ThreadOpenEvent;
  }
}
