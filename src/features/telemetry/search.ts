import { telemetryEmitter, type TelemetryEmitter } from "./emitter.ts";
import type {
  SearchCorrelation,
  SearchEvent,
  SearchGroupSnapshot,
  SearchQueryInfo,
  SearchResultInfo,
  SearchScope,
  SearchSessionEndReason,
} from "./search-events.ts";

type Session = {
  id: string;
  community: string;
  scope: SearchScope;
  revision: number;
  emit: (event: SearchEvent) => void;
};
type Query = {
  key: string;
  session: Session;
  id: string;
  attempt: number;
  started: number;
  observed: boolean;
  awaitingObservation: boolean;
  token?: object;
  info: SearchQueryInfo;
  snapshot?: string | undefined;
};
export type SearchObservation = Readonly<{
  request(): SearchCorrelation | undefined;
}>;

/** No timers, retained history, aggregation or export. One dialog and its current query.
 * Cohort changes retire old work rather than delivering raw data to replacement plugins. */
export function createSearchTelemetry(
  emitter: TelemetryEmitter = telemetryEmitter,
) {
  let session: Session | undefined;
  let query: Query | undefined;
  let cohortRetired = false;
  const active = (value: Query) =>
    query === value &&
    session === value.session &&
    emitter.hasListeners("search", value.session.community, {
      requireCommunities: true,
    }) &&
    emitter.revision("search") === value.session.revision;
  const identity = (value: Query) => ({
    sessionId: value.session.id,
    queryId: value.id,
    attempt: value.attempt,
  });
  const issue = (value: Query) =>
    value.session.emit({
      version: 1,
      type: "queryIssued",
      ...identity(value),
      community: value.session.community,
      scope: value.session.scope,
      ...value.info,
    });
  const close = (reason: SearchSessionEndReason) => {
    const previous = session;
    if (reason === "subscribers_changed") {
      cohortRetired = true;
    } else cohortRetired = false;
    session = undefined;
    query = undefined;
    previous?.emit({
      version: 1,
      type: "sessionEnd",
      sessionId: previous.id,
      reason,
    });
  };
  return {
    close,
    update(
      key: string,
      context: { community: string; scope: SearchScope },
      info: SearchQueryInfo,
      evaluatesMessages = true,
    ) {
      if (
        !emitter.hasListeners("search", context.community, {
          requireCommunities: true,
        })
      ) {
        close("subscribers_changed");
        return;
      }
      if (
        session &&
        (session.community !== context.community ||
          session.scope !== context.scope)
      )
        close("scope_changed");
      if (session && session.revision !== emitter.revision("search"))
        close("subscribers_changed");
      if (!session) {
        const emit = emitter.capture("search", context.community, {
          requireCommunities: true,
        });
        if (!emit) return;
        // A first subscriber can attach after a read was already dispatched too.
        cohortRetired = true;
        session = {
          id: crypto.randomUUID(),
          ...context,
          revision: emitter.revision("search"),
          emit,
        };
        emit({
          version: 1,
          type: "sessionStart",
          sessionId: session.id,
          ...context,
        });
      }
      // A listener can dispose itself (or change the cohort) during sessionStart.
      if (
        !emitter.hasListeners("search", context.community, {
          requireCommunities: true,
        }) ||
        session.revision !== emitter.revision("search")
      )
        return;
      if (query?.key === key && query.session === session) return;
      query = {
        key,
        session,
        id: crypto.randomUUID(),
        attempt: 1,
        started: performance.now(),
        observed: false,
        // A cohort-only render can commit an old in-flight read without
        // rerunning the search effect. Suppress its results/activation until
        // a fresh evaluation observes this query, or the input changes.
        awaitingObservation: cohortRetired && evaluatesMessages,
        info: Object.freeze({
          ...info,
          filters: Object.freeze({ ...info.filters }),
        }),
      };
      cohortRetired = false;
      issue(query);
    },
    observe(key: string): SearchObservation | undefined {
      const value = query;
      if (!value || value.key !== key || !active(value)) return;
      // A logical evaluation/retry owns one tuple across all of its pages
      // and read-budget fallbacks. A new evaluation retires the old handle.
      if (value.observed) {
        value.attempt++;
        value.started = performance.now();
        value.snapshot = undefined;
        issue(value);
      }
      value.observed = true;
      value.awaitingObservation = false;
      const token = {};
      value.token = token;
      return {
        request() {
          return active(value) && value.token === token
            ? Object.freeze({ queryId: value.id, attempt: value.attempt })
            : undefined;
        },
      };
    },
    matches(attempt: SearchCorrelation | undefined) {
      return !!(
        query &&
        attempt &&
        active(query) &&
        !query.awaitingObservation &&
        query.id === attempt.queryId &&
        query.attempt === attempt.attempt
      );
    },
    results(
      key: string,
      outcome: Extract<SearchEvent, { type: "resultsUpdated" }>["outcome"],
      groups: readonly SearchGroupSnapshot[],
    ) {
      const value = query;
      if (
        !value ||
        value.key !== key ||
        !active(value) ||
        value.awaitingObservation
      )
        return;
      const snapshot = JSON.stringify([value.attempt, outcome, groups]);
      if (snapshot === value.snapshot) return;
      value.snapshot = snapshot;
      const frozen = Object.freeze(
        groups.map((group) =>
          Object.freeze({
            ...group,
            results: Object.freeze(
              group.results.map((result) => Object.freeze({ ...result })),
            ),
          }),
        ),
      );
      value.session.emit({
        version: 1,
        type: "resultsUpdated",
        ...identity(value),
        outcome,
        durationMs: Math.max(0, Math.round(performance.now() - value.started)),
        groups: frozen,
      });
    },
    activate(
      key: string,
      result: SearchResultInfo & {
        group: string;
        position: number;
        belowMessages: boolean;
      },
    ) {
      const value = query;
      if (
        !value ||
        value.key !== key ||
        !active(value) ||
        value.awaitingObservation
      )
        return;
      value.session.emit({
        version: 1,
        type: "resultActivated",
        ...identity(value),
        ...result,
      });
    },
  };
}
export type SearchTelemetry = ReturnType<typeof createSearchTelemetry>;
