import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  parseOpenTarget,
  type NavigationScope,
  type OpenTarget,
} from "../../features/navigation/targets";
import type { RegisteredSearchSupplement } from "../../features/pages/service";
import type { SearchDestination } from "./SearchChoices";
import { relayOrigin } from "../../features/communities/destination";

/** The most rows one supplement shows. */
export const SUPPLEMENT_LIMIT = 8;
/** How long search waits for a supplement's answer before it counts as
 * failed. Enter and Ask wait while a supplement answers, so a plugin that
 * never answers must not hold them for good. Change notices restart the
 * search but not the wait for Enter and Ask: that starts again only after an
 * answer. */
export const SUPPLEMENT_WAIT = 1000;
const TEXT_LIMIT = 200;

export type PageTarget = Extract<OpenTarget, { kind: "page" }>;

/** What search needs to show and open plugin search supplements. */
export type SupplementSource = Readonly<{
  entries: readonly RegisteredSearchSupplement[];
  scope: NavigationScope;
  /** A registered page's icon, or undefined when the target names none. */
  pagePresentation: (
    target: PageTarget,
  ) => Pick<SearchDestination, "icon" | "image"> | undefined;
  /** Opens a row's target if the search, its scope and the supplement are
   * all still current. */
  open: (entry: RegisteredSearchSupplement, target: PageTarget) => void;
}>;

export type SupplementRow = Readonly<{
  key: string;
  label: string;
  detail?: string;
  target: PageTarget;
}>;

export type SupplementAnswer = Readonly<{
  entry: RegisteredSearchSupplement;
  state: "pending" | "ready" | "failed";
  rows: readonly SupplementRow[];
  status?: string;
  /** Whether Enter and Ask still wait for this supplement: it is answering,
   * and the wait for its answer to this text has not run out. */
  waiting: boolean;
  /** Whether this answer still belongs to the open query, scope and
   * registration, and no change notice came after its request. A row from an
   * answer that is no longer current must not open. */
  current: () => boolean;
  /** The deadline to wait for a replacement after a change notice, if time
   * remains. Read at selection time before React renders. */
  refreshDeadline: () => number | undefined;
}>;

type Answer = Readonly<{
  entry: RegisteredSearchSupplement;
  request: string;
  /** The supplement's change count when this answer's run began. */
  generation: number;
  state: SupplementAnswer["state"];
  rows: readonly SupplementRow[];
  status?: string;
}>;

const oneLine = (value: unknown): value is string =>
  typeof value === "string" &&
  !!value.trim() &&
  value.length <= TEXT_LIMIT &&
  !/[\r\n]/.test(value);

function sameScope(a: NavigationScope, b: NavigationScope) {
  try {
    return (
      a.viewer.toLowerCase() === b.viewer.toLowerCase() &&
      relayOrigin(a.communityOrigin) === relayOrigin(b.communityOrigin)
    );
  } catch {
    return false;
  }
}

/** Keeps the items that open one of the plugin's own registered pages in
 * this exact scope. Only the first `SUPPLEMENT_LIMIT` items are read, so a
 * long answer costs search no more than a short one. */
function acceptRows(
  entry: RegisteredSearchSupplement,
  result: unknown,
  scope: NavigationScope,
  hasPage: (target: PageTarget) => boolean,
) {
  // Each field is read once: a getter could answer the check and the use
  // differently.
  const { items: rawItems, status } =
    result && typeof result === "object"
      ? (result as { items?: unknown; status?: unknown })
      : {};
  const items = Array.isArray(rawItems)
    ? rawItems.slice(0, SUPPLEMENT_LIMIT)
    : [];
  const rows: SupplementRow[] = [];
  const ids = new Set<string>();
  let dropped = 0;
  for (const item of items) {
    const row = acceptRow(entry, item, scope, hasPage);
    if (!row || ids.has(row.key)) {
      dropped++;
      continue;
    }
    ids.add(row.key);
    rows.push(row);
  }
  if (dropped)
    console.warn(
      `Search supplement ${entry.key} returned ${dropped} invalid item${dropped === 1 ? "" : "s"}`,
    );
  return {
    rows,
    ...(oneLine(status) ? { status: status.trim() } : {}),
  };
}

function acceptRow(
  entry: RegisteredSearchSupplement,
  item: unknown,
  scope: NavigationScope,
  hasPage: (target: PageTarget) => boolean,
): SupplementRow | undefined {
  if (!item || typeof item !== "object") return undefined;
  const { id, label, detail, target } = item as Record<string, unknown>;
  if (
    typeof id !== "string" ||
    // The id becomes part of a DOM id and an IDREF, which whitespace breaks.
    !/^\S+$/.test(id) ||
    id.length > TEXT_LIMIT ||
    !oneLine(label) ||
    (detail !== undefined && !oneLine(detail))
  )
    return undefined;
  let parsed: OpenTarget;
  try {
    parsed = parseOpenTarget(target);
  } catch {
    return undefined;
  }
  if (
    parsed.kind !== "page" ||
    parsed.join !== undefined ||
    parsed.pluginId !== entry.pluginId ||
    !parsed.scope ||
    !sameScope(parsed.scope, scope) ||
    !hasPage(parsed)
  )
    return undefined;
  return {
    key: `${entry.key}/${id}`,
    label: label.trim(),
    ...(detail !== undefined ? { detail: detail.trim() } : {}),
    target: parsed,
  };
}

/**
 * Asks each plugin search supplement for the typed text. Each change of
 * text, scope or registration aborts the previous request, and an answer to
 * anything but the latest request is dropped.
 */
export function useSearchSupplements({
  entries,
  query,
  scope,
  hasPage,
  onWaitExpired,
}: {
  entries: readonly RegisteredSearchSupplement[];
  /** The typed text, or empty when search should not ask. */
  query: string;
  scope: NavigationScope;
  /** Whether a target names a page its plugin registered. */
  hasPage: (target: PageTarget) => boolean;
  /** Drops a held choice when this supplement's shared wait expires. */
  onWaitExpired?: (entry: RegisteredSearchSupplement) => void;
}): readonly SupplementAnswer[] {
  const text = query.trim();
  const request = text
    ? JSON.stringify([text, scope.viewer, scope.communityOrigin])
    : "";
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(
    () => new Map(),
  );
  const [versions, setVersions] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const latest = useRef({ request, entries });
  useLayoutEffect(() => {
    latest.current = { request, entries };
  });
  const hasPageRef = useRef(hasPage);
  hasPageRef.current = hasPage;
  const onWaitExpiredRef = useRef(onWaitExpired);
  onWaitExpiredRef.current = onWaitExpired;
  // Each change notice counts here at once, before search asks again: rows
  // from before it stay in place while the new answer loads, but cannot
  // open, since the item they name may be gone.
  const generations = useRef(new Map<string, number>());

  // A change notice asks again once, however often it fires before the
  // next render. Supplements are only watched while search can ask them.
  const asking = !!request;
  useEffect(() => {
    if (!asking) return;
    const stops = entries.map((entry) => {
      if (!entry.subscribe) return () => {};
      let queued = false;
      try {
        const stop = entry.subscribe(() => {
          generations.current.set(
            entry.key,
            (generations.current.get(entry.key) ?? 0) + 1,
          );
          if (queued) return;
          queued = true;
          queueMicrotask(() => {
            queued = false;
            setVersions((previous) =>
              new Map(previous).set(
                entry.key,
                (previous.get(entry.key) ?? 0) + 1,
              ),
            );
          });
        });
        return typeof stop === "function" ? stop : () => {};
      } catch (error) {
        console.warn(
          `Search supplement ${entry.key} could not subscribe`,
          error,
        );
        return () => {};
      }
    });
    return () => {
      for (const stop of stops) {
        try {
          stop();
        } catch {}
      }
    };
  }, [entries, asking]);

  const runs = useRef(
    new Map<
      string,
      { entry: RegisteredSearchSupplement; run: string; abort: () => void }
    >(),
  );
  // The wait for each supplement's answer to this text. It outlives the run
  // that started it, so change notices cannot extend it, and ends early only
  // when the supplement answers. A wait that ran out is marked `over`.
  const waits = useRef(
    new Map<
      string,
      {
        entry: RegisteredSearchSupplement;
        request: string;
        timer: ReturnType<typeof setTimeout>;
        deadline: number;
      }
    >(),
  );
  const [over, setOver] = useState<
    ReadonlyMap<string, { entry: RegisteredSearchSupplement; request: string }>
  >(() => new Map());
  // A reply resets the shared wait before React replaces the old row handlers.
  // Keep their deadline available until they can see the replacement.
  const replied = useRef(
    new WeakMap<
      RegisteredSearchSupplement,
      { request: string; generation: number; deadline: number }
    >(),
  );
  const endWait = (key: string) => {
    clearTimeout(waits.current.get(key)?.timer);
    waits.current.delete(key);
    setOver((before) => {
      if (!before.has(key)) return before;
      const after = new Map(before);
      after.delete(key);
      return after;
    });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `request` holds the text and scope; each answer is checked against it.
  useEffect(() => {
    const live = new Set(entries.map((entry) => entry.key));
    const ended: string[] = [];
    for (const [key, run] of runs.current)
      if (!live.has(key) || !request) {
        run.abort();
        runs.current.delete(key);
        endWait(key);
        ended.push(key);
      }
    // An answer outlives its run only while search keeps asking the same
    // supplement: one shown before search stopped asking could open before
    // the fresh answer arrives.
    if (ended.length)
      setAnswers((before) => {
        if (!ended.some((key) => before.has(key))) return before;
        const after = new Map(before);
        for (const key of ended) after.delete(key);
        return after;
      });
    if (!request) return;
    // The plugin gets its own frozen copy, so nothing it does to the request
    // changes the scope its rows are checked against.
    const hostScope = Object.freeze({
      viewer: scope.viewer,
      communityOrigin: scope.communityOrigin,
    });
    for (const entry of entries) {
      const run = `${request}\u0000${versions.get(entry.key) ?? 0}`;
      const previous = runs.current.get(entry.key);
      if (previous?.entry === entry && previous.run === run) continue;
      previous?.abort();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      runs.current.set(entry.key, {
        entry,
        run,
        abort: () => {
          clearTimeout(timer);
          controller.abort();
        },
      });
      const wait = waits.current.get(entry.key);
      if (wait?.entry !== entry || wait.request !== request) {
        endWait(entry.key);
        waits.current.set(entry.key, {
          entry,
          request,
          deadline: performance.now() + SUPPLEMENT_WAIT,
          timer: setTimeout(() => {
            onWaitExpiredRef.current?.(entry);
            setOver((before) =>
              new Map(before).set(entry.key, { entry, request }),
            );
          }, SUPPLEMENT_WAIT),
        });
      }
      const generation = generations.current.get(entry.key) ?? 0;
      // A change notice retires this run at once, before React aborts it.
      const superseded = () =>
        controller.signal.aborted ||
        (generations.current.get(entry.key) ?? 0) !== generation;
      const settle = (
        answer: Omit<Answer, "entry" | "request" | "generation">,
        answered = true,
      ) => {
        if (superseded()) return;
        clearTimeout(timer);
        // A plugin that answers, even with an error, gets a fresh wait for
        // its next search. One that ran out of time does not, so change
        // notices cannot keep Enter and Ask waiting.
        if (answered) {
          const wait = waits.current.get(entry.key);
          if (wait?.entry === entry && wait.request === request)
            replied.current.set(entry, {
              request,
              generation,
              deadline: wait.deadline,
            });
          endWait(entry.key);
        }
        setAnswers((before) =>
          new Map(before).set(entry.key, {
            entry,
            request,
            generation,
            ...answer,
          }),
        );
      };
      // An answer to an earlier request keeps showing while this one runs,
      // but only for the same text.
      setAnswers((before) => {
        const shown = before.get(entry.key);
        if (shown?.entry === entry && shown.request === request) return before;
        return new Map(before).set(entry.key, {
          entry,
          request,
          generation,
          state: "pending",
          rows: [],
        });
      });
      const fail = (error: unknown, answered = true) => {
        if (superseded()) return;
        console.warn(`Search supplement ${entry.key} failed`, error);
        settle({ state: "failed", rows: [] }, answered);
      };
      timer = setTimeout(() => {
        fail(new Error(`no answer within ${SUPPLEMENT_WAIT} ms`), false);
        controller.abort();
      }, SUPPLEMENT_WAIT);
      try {
        Promise.resolve(
          entry.search(
            Object.freeze({
              query: text,
              scope: Object.freeze({ ...hostScope }),
              limit: SUPPLEMENT_LIMIT,
              signal: controller.signal,
            }),
          ),
        ).then((result) => {
          // A superseded answer is never read.
          if (superseded()) return;
          let accepted: ReturnType<typeof acceptRows>;
          try {
            accepted = acceptRows(entry, result, hostScope, hasPageRef.current);
          } catch (error) {
            // Reading the answer runs plugin code too, as getters.
            fail(error);
            return;
          }
          settle({ state: "ready", ...accepted });
        }, fail);
      } catch (error) {
        fail(error);
      }
    }
  }, [request, entries, versions]);
  useEffect(
    () => () => {
      for (const run of runs.current.values()) run.abort();
      runs.current.clear();
      for (const wait of waits.current.values()) clearTimeout(wait.timer);
      waits.current.clear();
    },
    [],
  );

  // The rows each supplement last showed from a current answer. An answer
  // retired before it was ever shown never replaces them: its plugin is
  // already answering again. Rows from a search that ended are forgotten, so
  // asking the same text again never brings them back.
  const displayed = useRef(new Map<string, Answer>());
  const shown = !request
    ? []
    : entries.flatMap((entry) => {
        const answer = answers.get(entry.key);
        if (!answer || answer.entry !== entry || answer.request !== request)
          return [];
        const retired =
          (generations.current.get(entry.key) ?? 0) !== answer.generation;
        const last = displayed.current.get(entry.key);
        const kept =
          retired &&
          last &&
          last !== answer &&
          last.entry === entry &&
          last.request === request
            ? last
            : retired && last !== answer
              ? { ...answer, rows: [], status: undefined }
              : answer;
        return [{ answer, kept, retired }];
      });
  useLayoutEffect(() => {
    const showing = new Set<string>();
    for (const { answer, retired } of shown) {
      showing.add(answer.entry.key);
      if (!retired) displayed.current.set(answer.entry.key, answer);
    }
    for (const key of displayed.current.keys())
      if (!showing.has(key)) displayed.current.delete(key);
  });
  return shown.map(({ answer, kept, retired }) => {
    const { entry, generation, request: asked } = answer;
    const sameRequest = () =>
      latest.current.request === asked &&
      latest.current.entries.includes(entry);
    const sameGeneration = () =>
      (generations.current.get(entry.key) ?? 0) === generation;
    // An answer a change notice retired keeps the rows last shown, but its
    // plugin is answering again.
    const state = retired ? ("pending" as const) : answer.state;
    const ended = over.get(entry.key);
    return {
      entry,
      state,
      waiting:
        state === "pending" &&
        !(ended?.entry === entry && ended.request === asked),
      rows: kept.rows,
      ...(kept.status !== undefined ? { status: kept.status } : {}),
      current: () => sameRequest() && sameGeneration(),
      refreshDeadline: () => {
        if (!sameRequest() || sameGeneration()) return undefined;
        const now = performance.now();
        const wait = waits.current.get(entry.key);
        const reply = replied.current.get(entry);
        // Enter can also beat the effect that starts the next request.
        const deadline =
          reply?.request === asked && generation < reply.generation
            ? reply.deadline
            : wait?.entry === entry && wait.request === asked
              ? wait.deadline
              : now + SUPPLEMENT_WAIT;
        return deadline > now ? deadline : undefined;
      },
    };
  });
}
