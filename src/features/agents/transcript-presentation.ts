import { RESUMED_PROMPT } from "../../buzz-mcp/prompt";
import { parsePatch } from "../../shared/diffs/parse";
import { plainText, shortText } from "../markdown/plain-text";
import {
  buzzToolTitle,
  promptEventIds,
  type ToolDiff,
  type ToolItem,
  type TranscriptItem,
  type TranscriptTurn,
} from "./activity-transcript";

type ToolCategory =
  | "execute"
  | "read"
  | "edit"
  | "search"
  | "fetch"
  | "mcp"
  | "other";

type ParsedCommand = Readonly<{
  command: string;
  cwd?: string;
}>;

type SummarizedPath = Readonly<{
  file: string;
  dir: string;
}>;

export type HumanizedTool = Readonly<{
  verb: string;
  target: string;
  cwd?: string;
  rawName?: string;
  category: ToolCategory;
}>;

type FailureSummary = Readonly<{
  exitCode?: number;
  excerpt?: string;
}>;

export type DiffLine = Readonly<{
  kind: "context" | "add" | "remove";
  oldLine?: number;
  newLine?: number;
  text: string;
}>;

export type ParsedDiff = Readonly<{
  path: string;
  file: string;
  dir: string;
  isNew: boolean;
  hasLineNumbers: boolean;
  added: number;
  removed: number;
  lines: readonly DiffLine[];
}>;

export type DiffSummary = Readonly<{
  added: number;
  removed: number;
  hunks: readonly ParsedDiff[];
}>;

export type EditedFilePill = Readonly<{
  path: string;
  file: string;
  added: number;
  removed: number;
}>;

export type TurnSegment =
  | {
      kind: "item";
      id: string;
      item: TranscriptItem;
      isFinalAnswer?: boolean;
    }
  | {
      kind: "work-group";
      id: string;
      items: readonly TranscriptItem[];
      clustered: boolean;
      summary: string;
      durationMs?: number;
      hasFailure: boolean;
    };

export type PromptOriginKind =
  | "person"
  | "timer"
  | "watch"
  | "handoff"
  | "wake"
  | "compaction"
  | "request";

export type PromptOrigin = Readonly<{
  kind: PromptOriginKind;
  label: string;
  preview: string;
}>;

const BARE_SEARCH_NAMES = new Set(["grep", "glob", "search"]);
const BARE_FETCH_NAMES = new Set(["webfetch", "websearch", "fetch"]);
const BARE_READ_NAMES = new Set(["read"]);
const PREVIEW_SLICE_LIMIT = 4_096;

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
  return String(count);
}

/** Bounded single-line preview built on the shared Markdown flattener. */
export function previewText(raw: string, limit = 120): string {
  const firstLine =
    raw
      .slice(0, PREVIEW_SLICE_LIMIT)
      .split("\n")
      .map((line) => line.trim())
      .find(
        (line) => line.length > 0 && !/^```/.test(line) && !/^---+$/.test(line),
      ) ?? "";
  if (!firstLine) return "";
  return (
    plainText(firstLine, { limit, gfm: true }) || shortText(firstLine, limit)
  );
}

const extractWakeText = (body: string) => {
  const afterHeader = /(?:^|\n)Text:[ \t]*(?:\n([\s\S]+)|([^\n]+))/.exec(body);
  return (afterHeader?.[1] ?? afterHeader?.[2] ?? body).trim();
};

/** Classifies a turn prompt by its Buzz framing sections (Attention timer/watch,
 * self-handoff, wake, compaction continuation, person, or generic request) and
 * extracts a readable single-line preview. */
export function describePromptOrigin(
  item: Extract<TranscriptItem, { type: "prompt" }>,
): PromptOrigin {
  const byTag = (tag: string) =>
    item.sections.find((s) => s.tag === tag)?.body.trim();

  const timerBody = byTag("buzz-timer");
  if (timerBody !== undefined) {
    const promptLine = /^Prompt:\s*(.+)$/m.exec(timerBody)?.[1]?.trim();
    const timerName = /^Timer:\s*(.+)$/m.exec(timerBody)?.[1]?.trim();
    const preview =
      previewText(promptLine || timerName || item.text, 140) ||
      "Scheduled timer";
    return { kind: "timer", label: "Timer", preview };
  }

  const watchTask = byTag("watch-task");
  if (watchTask !== undefined) {
    const watchOutput = byTag("watch-output");
    const observed = byTag("observed-message");
    const observedContent = observed
      ? /"content"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(observed)?.[1]
      : undefined;
    let decodedObserved: string | undefined;
    if (observedContent) {
      try {
        decodedObserved = JSON.parse(`"${observedContent}"`) as string;
      } catch {
        decodedObserved = observedContent;
      }
    }
    const watchName = /(?:watch|Function subscription)\s+"([^"]+)"/.exec(
      watchTask,
    )?.[1];
    const preview =
      previewText(
        watchOutput || decodedObserved || watchName || watchTask,
        140,
      ) || "Attention watch";
    return { kind: "watch", label: "Watch", preview };
  }

  const handoff = byTag("self-handoff");
  if (handoff !== undefined) {
    return {
      kind: "handoff",
      label: "Handoff",
      preview:
        previewText(extractWakeText(handoff) || item.text, 140) || "Handoff",
    };
  }

  const wake = byTag("plugin-wake") ?? byTag("app-wake");
  if (wake !== undefined) {
    return {
      kind: "wake",
      label: "Wake",
      preview: previewText(extractWakeText(wake) || item.text, 140) || "Wake",
    };
  }

  const trimmed = item.text.trim();
  if (trimmed.startsWith("This session is being continued")) {
    return {
      kind: "compaction",
      label: "Compaction",
      preview: previewText(trimmed, 140) || "Continued session",
    };
  }

  // An author's name can load after the prompt first shows.
  const label = item.author ?? "Request";
  return {
    kind: item.author || item.authorPubkey ? "person" : "request",
    label,
    preview: previewText(trimmed, 140) || label,
  };
}

/** Finds the matching closing quote for a single- or double-quoted shell string starting at `start`. */
function scanQuoted(text: string, start: number): number {
  const quote = text[start];
  if (quote !== "'" && quote !== '"') return -1;
  let i = start + 1;
  while (i < text.length) {
    if (quote === "'") {
      if (text[i] === "'") {
        if (text.startsWith(`'\\''`, i)) {
          i += 4;
          continue;
        }
        if (text.startsWith(`'"'"'`, i)) {
          i += 5;
          continue;
        }
        return i;
      }
      i++;
    } else {
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === '"') return i;
      i++;
    }
  }
  return -1;
}

function unescapeShellQuoted(body: string, quote: "'" | '"'): string {
  return quote === "'"
    ? body.replaceAll(`'"'"'`, "'").replaceAll(`'\\''`, "'")
    : body.replace(/\\([\\"$`])/g, "$1");
}

function parseCdPrefix(
  line: string,
): { cwd: string; rest: string } | undefined {
  const match =
    /^cd\s+(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))(?:\s*(?:&&|;)\s*([\s\S]*)|\s*\\?)?$/.exec(
      line.trim(),
    );
  if (!match) return undefined;
  const rawDir = match[1] ?? match[2] ?? match[3] ?? "";
  const parts = rawDir.replace(/\/+$/, "").split("/").filter(Boolean);
  const rest = (match[4] ?? "").trim();
  return { cwd: parts.at(-1) || rawDir, rest: rest === "\\" ? "" : rest };
}

/** Unwraps multi-line `zsh -lc '...'` / `bash -lc "..."` wrappers and extracts leading `cd <dir>`. */
export function unwrapShellCommand(raw: string): ParsedCommand {
  let command = raw.trim();

  const prefix = /^(?:(?:\/[\w.-]+)*\/)?(?:zsh|bash|sh)\s+-(?:l?c|c)\s+/.exec(
    command,
  );
  if (prefix) {
    const qStart = prefix[0].length;
    const quote = command[qStart];
    if (quote === "'" || quote === '"') {
      const qEnd = scanQuoted(command, qStart);
      if (qEnd > qStart) {
        const inner = unescapeShellQuoted(
          command.slice(qStart + 1, qEnd),
          quote,
        );
        const suffix = command.slice(qEnd + 1).trim();
        command = suffix ? `${inner} ${suffix}` : inner;
      }
    }
  }

  let cwd: string | undefined;
  let first = "";
  for (const rawLine of command.split("\n")) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#") || line === "\\") continue;
    if (/^set\s+-[a-z]+(?:\s+(?:-o\s+)?\w+)*$/i.test(line)) continue;
    if (cwd) line = line.replace(/^(?:&&|;)\s*/, "").trim();
    const cd = parseCdPrefix(line);
    if (cd) {
      cwd = cd.cwd;
      if (!cd.rest) continue;
      first = cd.rest;
      break;
    }
    first = line;
    break;
  }

  return { command: first || command.trim(), ...(cwd ? { cwd } : {}) };
}

/** Splits an absolute or deep file path into prominent filename + concise parent directory. */
function summarizePath(fullPath: string): SummarizedPath {
  const normalized = fullPath.replace(/\\/g, "/").trim();
  const segments = normalized.split("/").filter(Boolean);
  const file = segments.at(-1) ?? normalized;
  if (segments.length <= 1) return { file, dir: "" };

  const anchorIdx = segments.findIndex((s) =>
    [
      "src",
      "tests",
      "crates",
      "packages",
      "docs",
      "scripts",
      "app",
      "lib",
    ].includes(s),
  );
  const dirSegments =
    anchorIdx >= 0 && anchorIdx < segments.length - 1
      ? segments.slice(anchorIdx, -1)
      : segments.slice(Math.max(0, segments.length - 3), -1);

  return { file, dir: dirSegments.join("/") };
}

function parseJsonInput(input: string): Record<string, unknown> | undefined {
  if (!input || input === "{}") return undefined;
  try {
    const parsed = JSON.parse(input);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractToolArgHint(
  item: ToolItem,
  keys: readonly string[] = [
    "description",
    "pattern",
    "query",
    "q",
    "url",
    "file_path",
    "path",
    "pr",
    "channel",
    "name",
    "slug",
    "tool_names",
  ],
): string {
  const parsed = parseJsonInput(item.input);
  if (!parsed) return "";
  for (const key of keys) {
    const value = parsed[key];
    if (typeof value === "string" && value.trim()) {
      return value.length > 80 ? `${value.slice(0, 79)}…` : value;
    }
    if (Array.isArray(value) && value.length > 0) {
      return value.map(String).join(", ").slice(0, 80);
    }
  }
  return "";
}

/**
 * Produces a concise, readable tool label while keeping non-Buzz third-party
 * tool names verbatim as sent by their adapter.
 */
export function humanizeTool(item: ToolItem): HumanizedTool {
  const fullTitle = item.title.trim();
  const firstLine =
    fullTitle
      .split("\n")
      .find((l) => l.trim().length > 0)
      ?.trim() ?? "";

  if (item.kind === "execute") {
    const rawCmd = fullTitle.replace(/^Run(?:\s+|$)/i, "");
    const parsed = unwrapShellCommand(rawCmd);
    return {
      verb: "Run",
      target: parsed.command || "command",
      ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
      category: "execute",
    };
  }

  if (item.kind === "edit" || item.kind === "delete" || item.kind === "move") {
    const pathCandidate =
      item.diffs[0]?.path ||
      item.paths[0] ||
      firstLine.replace(/^(?:Edit|Write|Delete|Move)(?:\s+|$)/i, "");
    const summarized = pathCandidate ? summarizePath(pathCandidate) : undefined;
    const isWriteOnly =
      item.diffs.length > 0 && item.diffs.every((d) => d.oldText === undefined);
    const verb =
      item.kind === "delete"
        ? "Delete"
        : item.kind === "move"
          ? "Move"
          : isWriteOnly
            ? "Write"
            : "Edit";
    const fileCount = new Set([...item.diffs.map((d) => d.path), ...item.paths])
      .size;
    const extraCount = fileCount > 1 ? ` (+${fileCount - 1} more)` : "";
    return {
      verb,
      target: summarized
        ? `${summarized.file}${extraCount}`
        : firstLine || "file",
      ...(summarized?.dir ? { cwd: summarized.dir } : {}),
      category: "edit",
    };
  }

  if (item.kind === "read") {
    const inputPath = extractToolArgHint(item, ["file_path", "path"]);
    const stripped = firstLine.replace(/^Read(?:\s+|$)/i, "");
    const pathCandidate =
      item.paths[0] ||
      inputPath ||
      (BARE_READ_NAMES.has(stripped.toLowerCase()) ? "" : stripped);
    const rangeMatch = /\s*(\(lines?\s+[^)]+\)|:\d+(?:-\d+)?)$/.exec(firstLine);
    const summarized = pathCandidate ? summarizePath(pathCandidate) : undefined;
    const suffix = rangeMatch?.[1] ? ` ${rangeMatch[1]}` : "";
    return {
      verb: "Read",
      target: summarized ? `${summarized.file}${suffix}` : firstLine || "file",
      ...(summarized?.dir ? { cwd: summarized.dir } : {}),
      category: "read",
    };
  }

  if (item.kind === "search") {
    const rawDetail = fullTitle.replace(/^Search(?:\s+|$)/i, "");
    if (!rawDetail || BARE_SEARCH_NAMES.has(rawDetail.toLowerCase())) {
      const pattern = extractToolArgHint(item, ["pattern", "query", "q"]);
      const pathHint = item.paths[0] || extractToolArgHint(item, ["path"]);
      const dir = pathHint ? summarizePath(pathHint).file : undefined;
      return {
        verb: "Search",
        target: pattern || pathHint || rawDetail || "workspace",
        ...(dir && pattern ? { cwd: dir } : {}),
        category: "search",
      };
    }
    const parsed = unwrapShellCommand(rawDetail);
    return {
      verb: "Search",
      target: parsed.command || item.paths[0] || "workspace",
      ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
      category: "search",
    };
  }

  if (item.kind === "fetch") {
    const detail = firstLine.replace(/^Fetch(?:\s+|$)/i, "");
    if (!detail || BARE_FETCH_NAMES.has(detail.toLowerCase())) {
      const target = extractToolArgHint(item, ["url", "query", "q"]);
      return {
        verb: "Fetch",
        target: target || detail || "URL",
        category: "fetch",
      };
    }
    return {
      verb: "Fetch",
      target: detail,
      category: "fetch",
    };
  }

  // Host's own Buzz tool titles only (never special-case plugins).
  const buzzTitle = buzzToolTitle(item);
  if (buzzTitle) {
    return {
      verb: buzzTitle,
      target: extractToolArgHint(item),
      rawName: firstLine,
      category: "mcp",
    };
  }

  if (item.kind === "think") {
    return {
      verb: "Think",
      target: firstLine.replace(/^Think(?:\s+|$)/i, ""),
      category: "other",
    };
  }

  const hint = extractToolArgHint(item, [
    "description",
    "query",
    "q",
    "pattern",
    "path",
  ]);
  return {
    verb: firstLine || "tool",
    target: hint,
    category:
      firstLine.includes(".") || firstLine.includes("__") ? "mcp" : "other",
  };
}

const EXIT_CODE_RE =
  /(?:Command exited with code|exit(?:ed with)?\s+(?:code|status)|Process exited with code)\s*:?\s*(-?\d+)/gi;
const EXIT_ONLY_LINE_RE =
  /^(?:(?:command|process)\s+)?exit(?:ed\s+with)?\s*(?:code|status)?\s*:?\s*-?\d+\.?$/i;

/** Extracts the final exit code and first non-boilerplate error line from a failed tool's output. */
export function extractFailureSummary(item: ToolItem): FailureSummary {
  const output = item.output || "";
  const exitMatches = [...output.matchAll(EXIT_CODE_RE)];
  const lastExit = exitMatches.at(-1)?.[1];
  const exitCode =
    lastExit !== undefined ? Number.parseInt(lastExit, 10) : undefined;

  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 0 &&
        !/^[-─═]+$/.test(l) &&
        !EXIT_ONLY_LINE_RE.test(l) &&
        !/^Process completed with exit code\s+-?\d+\.?$/i.test(l),
    );

  const errorLine =
    lines.find((l) =>
      /(?:Error:|Exception:|\b(?:error|failed|fail|exception|panic|fatal|denied|not found|cannot|assert|enoent)\b)/i.test(
        l,
      ),
    ) ?? lines[0];

  const excerpt = errorLine
    ? errorLine.length > 140
      ? `${errorLine.slice(0, 139)}…`
      : errorLine
    : undefined;

  return {
    ...(exitCode !== undefined && Number.isFinite(exitCode)
      ? { exitCode }
      : {}),
    ...(excerpt ? { excerpt } : {}),
  };
}

const splitLines = (text: string) =>
  text === "" ? [] : text.replace(/\n$/, "").split("\n");

/** Builds a ParsedDiff from a structured ToolDiff snippet without fabricating file line numbers. */
function parseToolDiff(diff: ToolDiff): ParsedDiff {
  const summary = summarizePath(diff.path);
  const isWriteOnly = diff.oldText === undefined;
  const before = isWriteOnly ? [] : splitLines(diff.oldText ?? "");
  const after = splitLines(diff.newText);

  let head = 0;
  while (
    head < before.length &&
    head < after.length &&
    before[head] === after[head]
  ) {
    head++;
  }
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail++;
  }

  const contextBeforeStart = Math.max(0, head - 2);
  const contextAfterEnd = Math.min(after.length, after.length - tail + 2);

  const lines: DiffLine[] = [];
  for (let i = contextBeforeStart; i < head; i++) {
    lines.push({ kind: "context", text: before[i] ?? "" });
  }

  const removed = before.slice(head, before.length - tail);
  const added = after.slice(head, after.length - tail);

  for (const text of removed) lines.push({ kind: "remove", text });
  for (const text of added) lines.push({ kind: "add", text });

  const newTailStart = after.length - tail;
  const tailCount = Math.min(2, contextAfterEnd - newTailStart);
  for (let i = 0; i < tailCount; i++) {
    lines.push({ kind: "context", text: after[newTailStart + i] ?? "" });
  }

  return {
    path: diff.path,
    file: summary.file,
    dir: summary.dir,
    isNew: false,
    hasLineNumbers: false,
    added: added.length,
    removed: removed.length,
    lines,
  };
}

/** Parses unified patch output via the shared `parsePatch` parser. */
function parseUnifiedDiffs(item: ToolItem): ParsedDiff[] {
  const trimmed = item.output.trimStart();
  if (!trimmed || !/^@@\s+-\d+/m.test(trimmed)) return [];
  const fallbackPath = item.paths[0] ?? "patch";
  const source =
    trimmed.startsWith("diff --git ") || trimmed.startsWith("--- ")
      ? trimmed
      : `--- a/${fallbackPath}\n+++ b/${fallbackPath}\n${trimmed}`;
  const files = parsePatch(source);
  if (!files?.length) return [];

  const result: ParsedDiff[] = [];
  for (const file of files) {
    const isNew = file.type === "add" || file.oldPath === "/dev/null";
    const rawPath =
      file.newPath && file.newPath !== "/dev/null"
        ? file.newPath
        : file.oldPath || fallbackPath;
    let added = 0;
    let removed = 0;
    const lines: DiffLine[] = [];
    for (const hunk of file.hunks) {
      for (const change of hunk.changes) {
        if (change.type === "insert") {
          added++;
          lines.push({
            kind: "add",
            newLine: change.lineNumber,
            text: change.content,
          });
        } else if (change.type === "delete") {
          removed++;
          lines.push({
            kind: "remove",
            oldLine: change.lineNumber,
            text: change.content,
          });
        } else {
          lines.push({
            kind: "context",
            oldLine: change.oldLineNumber,
            newLine: change.newLineNumber,
            text: change.content,
          });
        }
      }
    }
    if (!added && !removed) continue;
    const summary = summarizePath(rawPath);
    result.push({
      path: rawPath,
      file: summary.file,
      dir: summary.dir,
      isNew,
      hasLineNumbers: true,
      added,
      removed,
      lines,
    });
  }
  return result;
}

export function computeDiffSummary(item: ToolItem): DiffSummary {
  const hunks: ParsedDiff[] = item.diffs.map(parseToolDiff);
  if (!hunks.length && item.kind === "edit") {
    hunks.push(...parseUnifiedDiffs(item));
  }
  const added = hunks.reduce((sum, h) => sum + h.added, 0);
  const removed = hunks.reduce((sum, h) => sum + h.removed, 0);
  return { added, removed, hunks };
}

export function walkItems(
  items: readonly TranscriptItem[],
  visit: (item: TranscriptItem) => void,
): void {
  for (const item of items) {
    visit(item);
    if (item.type === "tool" && item.children?.length) {
      walkItems(item.children, visit);
    }
  }
}

export function isToolOwnFailure(item: ToolItem): boolean {
  return item.status === "failed" || item.status === "terminated";
}

export function countFailedChildren(item: ToolItem): number {
  if (!item.children?.length) return 0;
  let count = 0;
  walkItems(item.children, (child) => {
    if (child.type === "tool" && isToolOwnFailure(child)) count++;
  });
  return count;
}

export function isToolRunning(item: ToolItem): boolean {
  return item.status === "in_progress" || item.status === "pending";
}

/** Whether `item` is a reply posted to Buzz, or a script that posted one. */
export function holdsReply(item: TranscriptItem): boolean {
  return item.type === "message"
    ? item.posted === true
    : item.type === "tool" && !!item.children?.some(holdsReply);
}

const TURNS_READ_IN_FULL = 3;

/** Index of the first turn whose posted replies and person's prompts start
 * open: the newest few turns that have one. */
export function firstTurnReadInFull(turns: readonly TranscriptTurn[]): number {
  let left = TURNS_READ_IN_FULL;
  for (let index = turns.length - 1; index > 0; index--) {
    const has = turns[index]?.items.some((item) =>
      item.type === "prompt"
        ? describePromptOrigin(item).kind === "person"
        : holdsReply(item),
    );
    if (has && --left === 0) return index;
  }
  return 0;
}

const QUIET_ORIGIN_KINDS = new Set<PromptOriginKind>([
  "timer",
  "watch",
  "handoff",
  "wake",
]);

/** Returns a single-line summary when an automated turn (timer, watch, handoff,
 * or wake) finished cleanly without posting to Buzz, editing files, failing, or
 * showing a status notice, so it can start collapsed as one expandable row. */
export function quietAutomatedTurnPreview(
  turn: TranscriptTurn,
  headerPrompt: Extract<TranscriptItem, { type: "prompt" }> | undefined,
  state: "working" | "unknown" | "ended",
  interrupted = false,
): string | undefined {
  if (
    !headerPrompt ||
    turnStatus(turn, state, interrupted).status !== "completed" ||
    turn.stopReason === "stopped"
  ) {
    return undefined;
  }
  const origin = describePromptOrigin(headerPrompt);
  if (!QUIET_ORIGIN_KINDS.has(origin.kind)) return undefined;

  let hasVisibleOutcome = false;
  let lastUnpostedMessage = "";
  walkItems(turn.items, (item) => {
    if (item.type === "status") {
      hasVisibleOutcome = true;
    } else if (item.type === "message") {
      if (item.posted) hasVisibleOutcome = true;
      else if (item.text.trim()) lastUnpostedMessage = item.text;
    } else if (item.type === "tool") {
      if (
        item.kind === "edit" ||
        isToolOwnFailure(item) ||
        isToolRunning(item)
      ) {
        hasVisibleOutcome = true;
      }
    }
  });
  if (hasVisibleOutcome) return undefined;

  return (
    (lastUnpostedMessage ? previewText(lastUnpostedMessage, 140) : "") ||
    origin.preview
  );
}

function hasNestedReplyOrEdit(item: ToolItem): boolean {
  if (!item.children?.length) return false;
  let found = false;
  walkItems(item.children, (child) => {
    if (
      (child.type === "message" && child.posted === true) ||
      (child.type === "tool" && child.kind === "edit")
    ) {
      found = true;
    }
  });
  return found;
}

/** Deduplicated per-file pills for completed edits only (never failed/pending edits),
 * including edits nested inside script children. */
export function summarizeEditedFiles(
  items: readonly TranscriptItem[],
): EditedFilePill[] {
  const byPath = new Map<
    string,
    { path: string; file: string; added: number; removed: number }
  >();
  walkItems(items, (item) => {
    if (
      item.type !== "tool" ||
      item.kind !== "edit" ||
      item.status !== "completed"
    )
      return;
    const diff = computeDiffSummary(item);
    if (diff.hunks.length > 0) {
      for (const hunk of diff.hunks) {
        const existing = byPath.get(hunk.path);
        if (existing) {
          existing.added += hunk.added;
          existing.removed += hunk.removed;
        } else {
          byPath.set(hunk.path, {
            path: hunk.path,
            file: hunk.file,
            added: hunk.added,
            removed: hunk.removed,
          });
        }
      }
    } else {
      for (const p of item.paths) {
        if (!p || byPath.has(p)) continue;
        byPath.set(p, {
          path: p,
          file: summarizePath(p).file,
          added: 0,
          removed: 0,
        });
      }
    }
  });
  return [...byPath.values()];
}

function summarizeWorkGroup(items: readonly TranscriptItem[]): {
  summary: string;
  durationMs?: number;
  hasFailure: boolean;
} {
  let commands = 0;
  let reads = 0;
  let searches = 0;
  let edits = 0;
  let tools = 0;
  let thoughts = 0;
  let failed = 0;
  let minAt = Number.POSITIVE_INFINITY;
  let maxEnd = 0;

  for (const entry of items) {
    if (entry.at > 0) minAt = Math.min(minAt, entry.at);
    if (entry.type === "thought") {
      thoughts++;
      if (entry.at > 0) maxEnd = Math.max(maxEnd, entry.at);
    } else if (entry.type === "message") {
      if (entry.at > 0) maxEnd = Math.max(maxEnd, entry.at);
    } else if (entry.type === "tool") {
      if (isToolOwnFailure(entry) || countFailedChildren(entry) > 0) failed++;
      const end = entry.completedAt ?? entry.at;
      if (end > 0) maxEnd = Math.max(maxEnd, end);
      const cat = humanizeTool(entry).category;
      if (cat === "execute") commands++;
      else if (cat === "read") reads++;
      else if (cat === "search") searches++;
      else if (cat === "edit") edits++;
      else tools++;
    }
  }

  const parts: string[] = [];
  if (reads > 0) parts.push(`${reads} ${reads === 1 ? "read" : "reads"}`);
  if (searches > 0)
    parts.push(`${searches} ${searches === 1 ? "search" : "searches"}`);
  if (commands > 0)
    parts.push(`${commands} ${commands === 1 ? "command" : "commands"}`);
  if (edits > 0) parts.push(`${edits} ${edits === 1 ? "edit" : "edits"}`);
  if (tools > 0) parts.push(`${tools} ${tools === 1 ? "tool" : "tools"}`);
  if (thoughts > 0)
    parts.push(`${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}`);

  const durationMs =
    Number.isFinite(minAt) && maxEnd > minAt ? maxEnd - minAt : undefined;

  return {
    summary: parts.length ? parts.join(" · ") : "Activity",
    ...(durationMs !== undefined ? { durationMs } : {}),
    hasFailure: failed > 0,
  };
}

/**
 * Segments a turn's items in strict chronological order:
 * - Only promotes a leading non-steer prompt (at index 0 or immediately after a leading system prompt) when `!turn.partial`.
 * - Folds consecutive runs of 3+ routine items (with >=2 tools) into a `work-group`.
 * - Keeps edits, failures, running tools, pinned items, scripts with failed/nested edits or replies, prompts, plans, final/posted messages, and system prompts visible in place.
 */
export function segmentTurn(
  turn: TranscriptTurn,
  pinnedIds?: ReadonlySet<string>,
): {
  headerPrompt?: Extract<TranscriptItem, { type: "prompt" }>;
  segments: TurnSegment[];
} {
  const items = turn.items;
  let headerPromptIndex = -1;
  if (!turn.partial) {
    const firstNonSystem = items.findIndex((i) => i.type !== "system");
    const candidate = firstNonSystem >= 0 ? items[firstNonSystem] : undefined;
    if (candidate?.type === "prompt" && !candidate.steer) {
      headerPromptIndex = firstNonSystem;
    }
  }

  let lastMessageIndex = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.type === "message") {
      lastMessageIndex = i;
      break;
    }
  }

  const segments: TurnSegment[] = [];
  let pendingWork: TranscriptItem[] = [];

  const flushWork = () => {
    if (!pendingWork.length) return;
    const toolCount = pendingWork.filter((e) => e.type === "tool").length;
    const clustered = pendingWork.length >= 3 && toolCount >= 2;
    const stats = summarizeWorkGroup(pendingWork);
    segments.push({
      kind: "work-group",
      id: `work:${pendingWork[0]?.id ?? segments.length}`,
      items: pendingWork,
      clustered,
      ...stats,
    });
    pendingWork = [];
  };

  items.forEach((item, index) => {
    if (index === headerPromptIndex) return;

    if (item.type === "message") {
      const isFinalAnswer =
        item.posted === true ||
        (index === lastMessageIndex &&
          !items.slice(index + 1).some((next) => next.type === "tool"));
      if (!isFinalAnswer && !pinnedIds?.has(item.id)) {
        pendingWork.push(item);
        return;
      }
      flushWork();
      segments.push({
        kind: "item",
        id: item.id,
        item,
        isFinalAnswer,
      });
      return;
    }

    if (item.type === "tool") {
      if (
        isToolOwnFailure(item) ||
        isToolRunning(item) ||
        pinnedIds?.has(item.id) ||
        item.kind === "edit" ||
        countFailedChildren(item) > 0 ||
        hasNestedReplyOrEdit(item)
      ) {
        flushWork();
        segments.push({
          kind: "work-group",
          id: `work:${item.id}`,
          items: [item],
          clustered: false,
          ...summarizeWorkGroup([item]),
        });
        return;
      }
      pendingWork.push(item);
      return;
    }

    if (item.type === "thought") {
      pendingWork.push(item);
      return;
    }

    flushWork();
    segments.push({ kind: "item", id: item.id, item });
  });

  flushWork();

  const headerPrompt =
    headerPromptIndex >= 0
      ? (items[headerPromptIndex] as Extract<
          TranscriptItem,
          { type: "prompt" }
        >)
      : undefined;

  return {
    ...(headerPrompt ? { headerPrompt } : {}),
    segments,
  };
}

type Asked = Readonly<{ ids: readonly string[]; again: boolean }>;
/** Kept by turn, so a live refresh reads only the turns it changed. */
const askedOf = new WeakMap<TranscriptTurn, readonly Asked[]>();
/** The messages each of a turn's prompts gave, and whether Buzz gave them
 * again (`RESUMED_PROMPT`); its opening prompt, not a steer, comes first. */
function asked(turn: TranscriptTurn) {
  const kept = askedOf.get(turn);
  if (kept) return kept;
  const prompts = turn.items.flatMap((item) =>
    item.type === "prompt"
      ? {
          ids: promptEventIds(item.sections),
          // Text outside any section is Buzz's own: messages are quoted.
          again: item.sections.some(
            ({ tag, body }) => tag === "text" && body.includes(RESUMED_PROMPT),
          ),
        }
      : [],
  );
  askedOf.set(turn, prompts);
  return prompts;
}

/** The turns Buzz gave again after they stopped partway, and the stopped ones
 * they carry on: each the last turn before that was given the same message. */
export function resumedTurns(turns: readonly TranscriptTurn[]) {
  const resumed = new Set<string>();
  const interrupted = new Set<string>();
  const latest = new Map<string, string>();
  for (const turn of turns) {
    const { turnId } = turn;
    const prompts = asked(turn);
    if (prompts[0]?.again) resumed.add(turnId);
    for (const { ids, again } of prompts)
      for (const id of ids) {
        const before = latest.get(id);
        if (again && before && before !== turnId) interrupted.add(before);
        latest.set(id, turnId);
      }
  }
  return { resumed, interrupted };
}

export type TurnStatus =
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted"
  | "working"
  | "unknown";

export function turnStatus(
  turn: TranscriptTurn,
  state: "working" | "unknown" | "ended",
  /** A later turn carries it on. */
  interrupted = false,
): {
  status: TurnStatus;
  label: string;
} {
  const status =
    turn.error || turn.outcome === "error"
      ? "failed"
      : turn.outcome === "stopped"
        ? "stopped"
        : interrupted ||
            (turn.stopReason === "interrupted" && state !== "working")
          ? "interrupted"
          : turn.outcome === "unknown"
            ? "unknown"
            : turn.outcome === "ended"
              ? "completed"
              : state === "working"
                ? "working"
                : turn.endedAt
                  ? "completed"
                  : "unknown";
  const label =
    status === "failed"
      ? "Failed"
      : status === "stopped"
        ? "Stopped"
        : status === "interrupted"
          ? "Interrupted"
          : status === "working"
            ? "Working"
            : status === "completed"
              ? "Completed"
              : "Status unknown";
  return { status, label };
}
