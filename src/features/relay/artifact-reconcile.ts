import type {
  HostArtifactCollection,
  ReceivedArtifact,
} from "../artifact-storage/types";
import type { RelayEvent } from "./events";
import {
  ARTIFACT_INCREMENTAL_LIMITS,
  ArtifactIncrementalError,
  type ArtifactIncrementalChange,
  type ArtifactIncrementalReader,
} from "./artifact-incremental-reader";
import type { ArtifactRefresh } from "../artifact-storage/types";

export function receivedArtifact(
  event: RelayEvent,
  type: string,
): ReceivedArtifact {
  const one = (name: string) => {
    const tags = event.tags.filter(([key]) => key === name);
    if (tags.length !== 1 || tags[0]?.length !== 2)
      throw new Error("Invalid artifact envelope");
    return tags[0][1] as string;
  };
  const id = one("d");
  const channelId = one("h");
  const op = one("op");
  const previous = event.tags.filter(([key]) => key === "prev");
  if (
    event.kind !== 45010 ||
    one("ar") !== "1" ||
    one("type") !== type ||
    !["create", "update", "move", "delete", "restore"].includes(op) ||
    (op === "create"
      ? previous.length !== 0
      : previous.length !== 1 ||
        previous[0]?.length !== 2 ||
        !/^[0-9a-f]{64}$/.test(previous[0]?.[1] ?? ""))
  )
    throw new Error("Invalid artifact envelope");
  return {
    id,
    channelId,
    type,
    revision: {
      id: event.id,
      content: event.content,
      event,
    },
  };
}

const queryFor = (type: string) => ({
  artifact: "current" as const,
  kinds: [45010] as const,
  "#type": [type],
});
const sourceFor = (type: string) => JSON.stringify(queryFor(type));
const MAX_CURSOR_RETRIES = 2;
// Keep the full loop check when resuming. If the history exceeds this bound,
// restart the full capture after a failure.
const MAX_RETAINED_CURSORS = 64;

export type ArtifactFullCaptureProgress = {
  continuation?:
    | {
        refresh: ArtifactRefresh;
        expected: string | null;
        startedAt: string;
        cursor: string;
        cursors: Set<string>;
      }
    | undefined;
};

function waitForCursorRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", abort);
        resolve();
      },
      delay * (1 + Math.random() / 2),
    );
    signal.addEventListener("abort", abort, { once: true });
  });
}

function savedCheckpoint(value: string | null): string | undefined {
  if (!value) return;
  try {
    const saved = JSON.parse(value);
    if (
      saved?.protocol === "incremental-v1" &&
      typeof saved.checkpoint === "string"
    )
      return saved.checkpoint;
  } catch {}
}
async function applyChanges(
  collection: HostArtifactCollection,
  refresh: ArtifactRefresh,
  changes: readonly ArtifactIncrementalChange[],
  type: string,
  signal: AbortSignal,
) {
  let records: ReceivedArtifact[] = [];
  let availability: NonNullable<
    Parameters<HostArtifactCollection["applyBatch"]>[0]["availability"]
  >[number][] = [];
  async function flush() {
    if (!records.length && !availability.length) return;
    await collection.applyBatch(
      { source: refresh.source, refresh, records, availability },
      signal,
    );
    records = [];
    availability = [];
  }
  async function remove(id: string, channelId?: string) {
    const saved = await collection.get(id);
    signal.throwIfAborted();
    if (
      !saved ||
      (channelId !== undefined && saved.record.channelId !== channelId)
    )
      return;
    availability.push({
      id,
      expectedRevision: saved.record.current?.id ?? null,
      value: { state: "unavailable" },
    });
  }
  const pending = new Set<string>();
  for (const change of changes) {
    signal.throwIfAborted();
    if (change.type !== "removeChannel" && pending.has(change.artifactId)) {
      await flush();
      pending.clear();
    }
    if (change.type !== "removeChannel") pending.add(change.artifactId);
    if (change.type === "upsert") {
      const record = receivedArtifact(change.event, type);
      records.push(record);
      availability.push({
        id: record.id,
        expectedRevision: record.revision.id,
        value: { state: "available" },
      });
    } else if (change.type === "remove") await remove(change.artifactId);
    else {
      await flush();
      pending.clear();
      let after: string | undefined;
      do {
        const page = await collection.knownIds({
          channelId: change.channelId,
          ...(after !== undefined ? { after } : {}),
          limit: 100,
        });
        signal.throwIfAborted();
        for (const id of page.ids) await remove(id, change.channelId);
        await flush();
        after = page.next;
      } while (after !== undefined);
    }
  }
  await flush();
}
async function currentBatch(
  reader: ArtifactIncrementalReader,
  collection: HostArtifactCollection,
  refresh: ArtifactRefresh,
  type: string,
  ids: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  try {
    const result = await reader.current(queryFor(type), ids, signal);
    signal.throwIfAborted();
    await applyChanges(collection, refresh, result.changes, type, signal);
  } catch (error) {
    if (
      !(error instanceof ArtifactIncrementalError) ||
      error.code !== "incremental_limit" ||
      ids.length === 1
    )
      throw error;
    const middle = Math.ceil(ids.length / 2);
    await currentBatch(
      reader,
      collection,
      refresh,
      type,
      ids.slice(0, middle),
      signal,
    );
    await currentBatch(
      reader,
      collection,
      refresh,
      type,
      ids.slice(middle),
      signal,
    );
  }
}
async function revalidateKnown(
  reader: ArtifactIncrementalReader,
  collection: HostArtifactCollection,
  refresh: ArtifactRefresh,
  type: string,
  signal: AbortSignal,
) {
  let after: string | undefined;
  do {
    const page = await collection.knownIds({
      ...(after !== undefined ? { after } : {}),
      limit: ARTIFACT_INCREMENTAL_LIMITS.currentRows,
    });
    signal.throwIfAborted();
    if (page.ids.length)
      await currentBatch(reader, collection, refresh, type, page.ids, signal);
    after = page.next;
  } while (after !== undefined);
}
async function reportFailure(
  collection: HostArtifactCollection,
  refresh: ArtifactRefresh,
  error: unknown,
  signal: AbortSignal,
  requested: boolean,
) {
  const permanent =
    error instanceof ArtifactIncrementalError &&
    [
      "incremental_limit",
      "incremental_invalid",
      "incremental_unsupported_scope",
    ].includes(error.code);
  if (!signal.aborted && (requested || permanent))
    await collection.setRefreshError(
      refresh,
      error instanceof ArtifactIncrementalError &&
        error.code === "incremental_limit"
        ? "The relay limit prevents a refresh of saved data"
        : "Could not refresh saved data",
      signal,
    );
}
export async function reconcileArtifactCurrent(
  reader: ArtifactIncrementalReader,
  collection: HostArtifactCollection,
  type: string,
  ids: readonly string[],
  signal: AbortSignal,
  options: { reportFailure?: boolean } = {},
) {
  const refresh = await collection.beginRefresh(sourceFor(type));
  try {
    for (
      let offset = 0;
      offset < ids.length;
      offset += ARTIFACT_INCREMENTAL_LIMITS.currentRows
    )
      await currentBatch(
        reader,
        collection,
        refresh,
        type,
        ids.slice(offset, offset + ARTIFACT_INCREMENTAL_LIMITS.currentRows),
        signal,
      );
    signal.throwIfAborted();
  } catch (error) {
    await reportFailure(
      collection,
      refresh,
      error,
      signal,
      options.reportFailure === true,
    );
    throw error;
  }
}
export async function reconcileArtifactDelta(
  reader: ArtifactIncrementalReader,
  collection: HostArtifactCollection,
  type: string,
  signal: AbortSignal,
  options: {
    reportFailure?: boolean;
    cursorRetryDelay?: () => number | undefined;
    fullCapture?: ArtifactFullCaptureProgress;
    recovery?: {
      state: { rejectedCheckpoint?: string | undefined };
      admit: (rejected: boolean) => (() => void) | undefined;
    };
  } = {},
) {
  const progress = options.fullCapture;
  const previous = progress?.continuation;
  if (progress) progress.continuation = undefined;
  const source = sourceFor(type);
  const resume =
    previous?.refresh.source === source &&
    previous.expected === (await collection.checkpoint())
      ? previous
      : undefined;
  // Reuse the refresh generation so a competing refresh invalidates the
  // resumed commits. A fresh source binding can drop an old checkpoint.
  const refresh = resume?.refresh ?? (await collection.beginRefresh(source));
  const expected = resume ? resume.expected : await collection.checkpoint();
  signal.throwIfAborted();
  let checkpoint = savedCheckpoint(expected);
  const reset = options.recovery;
  if (reset && reset.state.rejectedCheckpoint !== checkpoint)
    reset.state.rejectedCheckpoint = undefined;
  if (reset?.state.rejectedCheckpoint !== undefined) checkpoint = undefined;
  let recovery = checkpoint === undefined;
  let release: (() => void) | undefined;
  const admitFullCapture = () => {
    if (!reset) return true;
    signal.throwIfAborted();
    release = reset.admit(reset.state.rejectedCheckpoint !== undefined);
    return release !== undefined;
  };
  try {
    if (recovery && !admitFullCapture()) {
      if (progress) progress.continuation = resume;
      return "deferred";
    }
    let next: string;
    while (true) {
      let cursor = recovery ? resume?.cursor : undefined;
      try {
        let startedAt = recovery ? resume?.startedAt : undefined;
        let retries = 0;
        const cursors =
          (recovery ? resume?.cursors : undefined) ?? new Set<string>();
        while (true) {
          signal.throwIfAborted();
          let page: Awaited<ReturnType<ArtifactIncrementalReader["delta"]>>;
          try {
            page = await reader.delta(
              queryFor(type),
              cursor !== undefined
                ? { cursor }
                : checkpoint !== undefined
                  ? { checkpoint }
                  : {},
              signal,
            );
          } catch (error) {
            if (
              cursor === undefined ||
              !(error instanceof ArtifactIncrementalError) ||
              error.code !== "incremental_unavailable" ||
              error.status !== 503
            )
              throw error;
            signal.throwIfAborted();
            // The same 503 can mean a busy relay or a failed read. Only
            // retry in place while the collection has a short retry left.
            const delay =
              retries < MAX_CURSOR_RETRIES
                ? options.cursorRetryDelay?.()
                : undefined;
            if (delay === undefined) {
              if (
                recovery &&
                progress &&
                startedAt !== undefined &&
                cursors.size <= MAX_RETAINED_CURSORS
              ) {
                progress.continuation = {
                  refresh,
                  expected,
                  startedAt,
                  cursor,
                  cursors,
                };
              }
              throw error;
            }
            retries++;
            await waitForCursorRetry(delay, signal);
            continue;
          }
          signal.throwIfAborted();
          if (startedAt !== undefined && page.startedAt !== startedAt)
            throw new Error("Artifact sync capture changes between pages");
          if (page.nextCursor !== null && cursors.has(page.nextCursor))
            throw new Error("Artifact sync page cursor repeats");
          startedAt = page.startedAt;
          await applyChanges(collection, refresh, page.changes, type, signal);
          if (page.nextCursor === null) {
            if (!page.checkpoint)
              throw new Error("Artifact sync completion has no checkpoint");
            next = page.checkpoint;
            break;
          }
          cursors.add(page.nextCursor);
          cursor = page.nextCursor;
        }
        break;
      } catch (error) {
        if (
          !(error instanceof ArtifactIncrementalError) ||
          (error.code !== "incremental_reset" &&
            !(
              error.code === "incremental_invalid" &&
              error.status === 400 &&
              checkpoint !== undefined &&
              cursor === undefined
            )) ||
          recovery
        )
          throw error;
        signal.throwIfAborted();
        // Keep the saved checkpoint for the final compare-and-set. Remember
        // its refusal before asking for a turn, which can be deferred.
        if (reset) reset.state.rejectedCheckpoint = checkpoint;
        if (!admitFullCapture()) return "deferred";
        checkpoint = undefined;
        recovery = true;
      }
    }
    if (recovery)
      await revalidateKnown(reader, collection, refresh, type, signal);
    signal.throwIfAborted();
    await collection.completeRefresh(
      refresh,
      {
        expected,
        next: JSON.stringify({ protocol: "incremental-v1", checkpoint: next }),
      },
      signal,
    );
    if (reset) reset.state.rejectedCheckpoint = undefined;
    if (recovery) return "full";
  } catch (error) {
    await reportFailure(
      collection,
      refresh,
      error,
      signal,
      options.reportFailure === true,
    );
    throw error;
  } finally {
    release?.();
  }
}
