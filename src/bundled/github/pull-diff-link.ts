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
