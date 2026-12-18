import type { Change } from "gitdiff-parser";
import { parsePatch, type FileData } from "../diffs/parse";
import { lineRange } from "./code";
import { parseGitHubReference, type GitHubReference } from "./references";

export type DiffSide = "L" | "R";
export type DiffLine = Readonly<{ side: DiffSide; line: number }>;
export type DiffLines = Readonly<{ start: DiffLine; end: DiffLine }>;

/** A link to a file (and optionally lines) in a pull request's Files changed tab. */
export type PullDiffLink = Readonly<{
  reference: GitHubReference;
  /** Lowercase 64-hex SHA-256 of the file path in the diff. */
  fileHash: string;
  lines?: DiffLines | undefined;
}>;

const DIFF_HASH = /^#diff-([0-9a-f]{64})(?:([LR])(\d+)(?:-([LR])(\d+))?)?$/i;

/** Parses `https://github.com/<owner>/<repo>/pull/<n>/(files|changes)#diff-<sha256>([LR]<n>(-[LR]<n>)?)?`. */
export function parsePullDiffLink(value: string): PullDiffLink | undefined {
  const reference = parseGitHubReference(value, { pullSubtargets: true });
  if (reference?.kind !== "pull") return;
  const url = new URL(value);
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 5 || (parts[4] !== "files" && parts[4] !== "changes"))
    return;
  const match = DIFF_HASH.exec(url.hash);
  if (!match) return;
  const fileHash = (match[1] as string).toLowerCase();
  let lines: DiffLines | undefined;
  if (match[2] && match[3]) {
    const startSide = match[2].toUpperCase() as DiffSide;
    const endSide = match[4] ? (match[4].toUpperCase() as DiffSide) : startSide;
    if (startSide === endSide) {
      const range = lineRange(match[3], match[5]);
      if (!range) return;
      lines = {
        start: { side: startSide, line: range.start },
        end: { side: endSide, line: range.end },
      };
    } else {
      const start = lineRange(match[3]);
      const end = match[5] ? lineRange(match[5]) : undefined;
      if (!start || !end) return;
      lines = {
        start: { side: startSide, line: start.start },
        end: { side: endSide, line: end.start },
      };
    }
  }
  return { reference, fileHash, ...(lines && { lines }) };
}

/** GitHub's `#diff-<sha256>` file identifier: lowercase SHA-256 of the UTF-8 file path. */
export async function diffFileHash(path: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(path),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Short label for a diff line range, e.g. `line 12` or `lines 12–30`. */
export function formatDiffLines({ start, end }: DiffLines): string {
  const first = Math.min(start.line, end.line);
  const last = Math.max(start.line, end.line);
  return first === last ? `line ${first}` : `lines ${first}–${last}`;
}

export type SlicedDiff = Readonly<{
  path: string;
  patch: string;
  files: FileData[];
  lineCount: number;
}>;

function matchesDiffLine(change: Change, target: DiffLine): boolean {
  if (change.type === "normal") {
    return target.side === "L"
      ? change.oldLineNumber === target.line
      : change.newLineNumber === target.line;
  }
  if (change.type === "delete") {
    return target.side === "L" && change.lineNumber === target.line;
  }
  return target.side === "R" && change.lineNumber === target.line;
}

/** Extracts a single-hunk unified patch of up to `maxLines` lines covering
 * `lines` from one file's patch, or undefined when the file is binary,
 * unparseable, or does not contain the linked start line. */
export function sliceDiffPatch(
  filePatch: string,
  filePath: string,
  lines: DiffLines,
  maxLines: number,
): SlicedDiff | undefined {
  if (maxLines < 1) return undefined;
  const parsed = parsePatch(filePatch);
  const file = parsed?.[0];
  if (!file || file.isBinary || !file.hunks.length) return undefined;
  const firstHunk = filePatch.search(/^@@ /m);
  if (firstHunk < 0) return undefined;
  const header = filePatch.slice(0, firstHunk).trimEnd();
  for (const hunk of file.hunks) {
    const startIdx = hunk.changes.findIndex((change) =>
      matchesDiffLine(change, lines.start),
    );
    const endIdx = hunk.changes.findIndex((change) =>
      matchesDiffLine(change, lines.end),
    );
    if (startIdx < 0 && endIdx < 0) continue;
    const from =
      startIdx >= 0 && endIdx >= 0
        ? Math.min(startIdx, endIdx)
        : startIdx >= 0
          ? startIdx
          : endIdx;
    const naturalTo =
      startIdx >= 0 && endIdx >= 0
        ? Math.max(startIdx, endIdx)
        : hunk.changes.length - 1;
    const to = Math.min(naturalTo, from + maxLines - 1);
    const slice = hunk.changes.slice(from, to + 1);
    if (!slice.length) return undefined;
    const oldLines = slice.filter((c) => c.type !== "insert").length;
    const newLines = slice.filter((c) => c.type !== "delete").length;
    const firstOld = slice.find((c) => c.type !== "insert");
    const firstNew = slice.find((c) => c.type !== "delete");
    const oldStart = firstOld
      ? firstOld.type === "normal"
        ? firstOld.oldLineNumber
        : firstOld.lineNumber
      : 0;
    const newStart = firstNew
      ? firstNew.type === "normal"
        ? firstNew.newLineNumber
        : firstNew.lineNumber
      : 0;
    const body = slice
      .map(
        (change) =>
          `${change.type === "insert" ? "+" : change.type === "delete" ? "-" : " "}${change.content}`,
      )
      .join("\n");
    const patch = `${header}\n@@ -${oldStart},${oldLines} +${newStart},${newLines} @@\n${body}\n`;
    const files = parsePatch(patch);
    if (!files?.length) return undefined;
    return { path: filePath, patch, files, lineCount: slice.length };
  }
  return undefined;
}

/** Finds the single-file patch in `diff` matching `fileHash` (preferring the
 * later record for R-side links when a path appears twice, e.g. symlink swap). */
export async function findDiffFilePatch(
  parts: readonly Readonly<{ patch: string; path: string | undefined }>[],
  fileHash: string,
  side?: DiffSide,
): Promise<Readonly<{ patch: string; path: string }> | undefined> {
  const hashes = await Promise.all(
    parts.map((part) =>
      part.path ? diffFileHash(part.path) : Promise.resolve(undefined),
    ),
  );
  const index =
    side === "R" ? hashes.lastIndexOf(fileHash) : hashes.indexOf(fileHash);
  const found = index >= 0 ? parts[index] : undefined;
  return found?.path ? { patch: found.patch, path: found.path } : undefined;
}
