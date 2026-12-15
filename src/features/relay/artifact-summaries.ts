import { ReadError } from "./errors";
import { LEGACY_ARTIFACT_VIEW_ERROR, readApiFailure } from "./http-admission";

export type ArtifactSummary = Readonly<{
  artifactId: string;
  channelId: string;
  artifactType: string;
  revision: string;
  editor: string;
  createdAt: number;
  deleted: boolean;
  title: string | null;
  preview: string | null;
  previousRevision: string | null;
  cursor?: string;
}>;

type SummaryQuery = Readonly<{
  artifact: "current" | "head" | "history";
  kinds: readonly [45010];
  limit: number;
  offset?: number;
}> &
  Readonly<Partial<Record<`#${string}`, readonly string[]>>>;

export const ARTIFACT_BODY_MATCH_MAX_BYTES = 32_768;

export type ArtifactSummaryFilter = Readonly<{
  artifact: "summary";
  query: SummaryQuery;
  bodyContains?: string;
  cursor?: string;
}>;

export type ArtifactSummaryReader = (
  filter: ArtifactSummaryFilter,
  signal: AbortSignal,
  priority?: "foreground" | "background",
) => Promise<readonly ArtifactSummary[]>;

const hex = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

export function artifactSummaryCapability(info: Record<string, unknown>) {
  const artifacts = info.artifacts;
  if (!artifacts || typeof artifacts !== "object" || !("summary" in artifacts))
    return false;
  const summary = artifacts.summary;
  return (
    !!summary &&
    typeof summary === "object" &&
    "version" in summary &&
    summary.version === 1
  );
}

/** Older NIP-AR relays reject the summary view before parsing its query. */
export function isArtifactSummaryUnsupported(error: unknown): boolean {
  return (
    (error instanceof ReadError &&
      error.status === 400 &&
      error.message === LEGACY_ARTIFACT_VIEW_ERROR) ||
    error ===
      `The community refused the agent read: ${LEGACY_ARTIFACT_VIEW_ERROR}`
  );
}

function isSummary(value: unknown): value is ArtifactSummary {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<ArtifactSummary>;
  const boundedText = (text: unknown) =>
    typeof text === "string" && encoder.encode(text).byteLength <= 512;
  return (
    typeof row.artifactId === "string" &&
    uuid.test(row.artifactId) &&
    typeof row.channelId === "string" &&
    uuid.test(row.channelId) &&
    typeof row.artifactType === "string" &&
    typeof row.revision === "string" &&
    hex.test(row.revision) &&
    typeof row.editor === "string" &&
    hex.test(row.editor) &&
    typeof row.createdAt === "number" &&
    Number.isSafeInteger(row.createdAt) &&
    row.createdAt >= 0 &&
    row.createdAt <= 8_640_000_000_000 &&
    typeof row.deleted === "boolean" &&
    (row.deleted ? row.title === null : boundedText(row.title)) &&
    (row.preview === null || (!row.deleted && boundedText(row.preview))) &&
    (row.previousRevision === null ||
      (typeof row.previousRevision === "string" &&
        hex.test(row.previousRevision)))
  );
}

export function createArtifactSummaryReader(
  request: (
    filter: ArtifactSummaryFilter,
    signal: AbortSignal,
    priority: "foreground" | "background",
  ) => Promise<Response>,
): ArtifactSummaryReader {
  return async (filter, signal, priority = "foreground") => {
    signal.throwIfAborted();
    const response = await request(filter, signal, priority);
    if (!response.ok) {
      const failure = await readApiFailure(response);
      throw new ReadError(
        failure.denied ? "denied" : "unavailable",
        failure.error,
        response.status,
        failure.retryAfterMs,
      );
    }
    const result = await response.json();
    signal.throwIfAborted();
    return parseArtifactSummaries(result, filter);
  };
}

export function parseArtifactSummaries(
  result: unknown,
  filter: ArtifactSummaryFilter,
): readonly ArtifactSummary[] {
  const rows = (result as { summaries?: unknown } | null)?.summaries;
  if (
    !Array.isArray(rows) ||
    rows.length > filter.query.limit ||
    !rows.every(
      (row) =>
        isSummary(row) &&
        (filter.query.artifact !== "history" ||
          (typeof row.cursor === "string" &&
            /^-?\d{1,19}:[0-9a-f]{64}$/.test(row.cursor) &&
            row.cursor.endsWith(`:${row.revision}`))),
    )
  )
    throw new ReadError(
      "invalid-response",
      "Invalid artifact summary response",
    );
  return rows;
}
