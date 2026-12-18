/** Raw, in-process search observations. Consumers own consent and redaction. */
export type SearchScope = "global" | "conversation";
export type SearchCorrelation = Readonly<{ queryId: string; attempt: number }>;
export type SearchResultSource = "relay" | "device" | "local" | "unknown";
export type SearchResultInfo = Readonly<{
  kind: string;
  eventId: string | null;
  relayRank: number | null;
  source: SearchResultSource;
}>;
export type SearchGroupSnapshot = Readonly<{
  group: string;
  results: readonly (SearchResultInfo & Readonly<{ key: string }>)[];
}>;
export type SearchQueryInfo = Readonly<{
  queryText: string;
  filters: Readonly<Record<string, string | number | null | undefined>>;
  sort: "relevance" | "newest";
}>;
export type SearchSessionEndReason =
  | "closed"
  | "scope_changed"
  | "disposed"
  | "subscribers_changed";
type QueryIdentity = SearchCorrelation & Readonly<{ sessionId: string }>;
export type SearchEvent =
  | Readonly<{
      version: 1;
      type: "sessionStart";
      sessionId: string;
      community: string;
      scope: SearchScope;
    }>
  | (QueryIdentity &
      SearchQueryInfo &
      Readonly<{
        version: 1;
        type: "queryIssued";
        community: string;
        scope: SearchScope;
      }>)
  | (QueryIdentity &
      Readonly<{
        version: 1;
        type: "resultsUpdated";
        outcome: "loading" | "ok" | "error" | "offline";
        durationMs: number;
        groups: readonly SearchGroupSnapshot[];
      }>)
  | (QueryIdentity &
      SearchResultInfo &
      Readonly<{
        version: 1;
        type: "resultActivated";
        group: string /** One-based within the group actually displayed. */;
        position: number;
        belowMessages: boolean;
      }>)
  | Readonly<{
      version: 1;
      type: "sessionEnd";
      sessionId: string;
      reason: SearchSessionEndReason;
    }>;

declare module "./events" {
  interface TelemetryTopics {
    search: SearchEvent;
  }
}
