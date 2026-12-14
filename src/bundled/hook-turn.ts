// The current turn of a Claude or Codex agent, for agent hooks, read from the
// transcript the harness writes. Hook input names the file, so each parser
// checks that what it read belongs to the trusted session before using it.
import type { AgentTurnEntry } from "../features/agents/hooks";
import type { Host } from "../features/host/service";

type Files = Required<Pick<Host, "stat" | "readFilePage">>;
type Record = { [key: string]: unknown };
/** The turn from a transcript's first record and the records at its end;
 * `whole` when those are all of them. Undefined when it isn't `session`'s. */
type Parse = (
  head: Record | undefined,
  records: readonly Record[],
  session: string,
  whole: boolean,
) => AgentTurnEntry[] | undefined;

/** How much of a transcript's end is read. */
const TAIL = 2_000_000;
const HEAD = 512_000;
const CHARS = 8000;
const ENTRIES = 100;
const BYTES = 50_000;

/** The hook context's `turn`, which reads `session`'s turn on first call
 * from the transcript the hook input names. */
export function hookTurn(
  host: Partial<Files>,
  input: unknown,
  session: string,
  parse: Parse,
): { turn?: () => Promise<readonly AgentTurnEntry[] | undefined> } {
  const { stat, readFilePage } = host;
  const path = (input as { transcript_path?: unknown } | null)?.transcript_path;
  if (!stat || !readFilePage || typeof path !== "string" || !path || !session)
    return {};
  const files = {
    stat: stat.bind(host),
    readFilePage: readFilePage.bind(host),
  };
  let turn: Promise<readonly AgentTurnEntry[] | undefined> | undefined;
  return {
    turn: () =>
      (turn ??= read(files, path)
        .then(({ head, records, whole }) => {
          const entries = parse(head, records, session, whole);
          return entries && bound(entries);
        })
        .catch(() => undefined)),
  };
}

async function read(files: Files, path: string) {
  const { size } = await files.stat(path);
  const page = async (start: number, end: number) => {
    // The harness may append meanwhile; a shorter read means it was replaced.
    const { bytes } = await files.readFilePage(path, start, end);
    if (bytes.byteLength !== end - start)
      throw new Error("The transcript changed");
    return new TextDecoder().decode(bytes);
  };
  const whole = size <= TAIL;
  const tail = await page(Math.max(0, size - TAIL), size);
  // Past the first newline, a partial record is never parsed.
  const lines = (whole ? tail : tail.slice(tail.indexOf("\n") + 1)).split("\n");
  const first = whole
    ? lines[0]
    : (await page(0, Math.min(HEAD, size))).split("\n")[0];
  return {
    head: parsed(first),
    records: lines.flatMap((line): Record[] => {
      const record = parsed(line);
      return record ? [record] : [];
    }),
    whole,
  };
}

function parsed(line: string | undefined): Record | undefined {
  try {
    const value: unknown = JSON.parse(line ?? "");
    return value && typeof value === "object" ? (value as Record) : undefined;
  } catch {
    return undefined; // Being written, or cut by the read.
  }
}

/** Keeps each entry's end, and the prompt with the latest entries. */
function bound(entries: AgentTurnEntry[]): AgentTurnEntry[] {
  const kept = entries.map((entry) => ({
    role: entry.role,
    text: entry.text.slice(-CHARS),
  }));
  const bytes = () => new TextEncoder().encode(JSON.stringify(kept)).length;
  while (kept.length > ENTRIES || (kept.length > 1 && bytes() > BYTES))
    kept.splice(kept[0]?.role === "user" && kept.length > 1 ? 1 : 0, 1);
  return kept;
}

function lastIndex<T>(values: readonly T[], test: (value: T) => boolean) {
  const i = [...values].reverse().findIndex(test);
  return i < 0 ? -1 : values.length - 1 - i;
}

const text = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");
const entry = (role: AgentTurnEntry["role"], value: unknown) => {
  const body = text(value);
  return body.trim() ? [{ role, text: body }] : [];
};

/** Codex rollouts: a `session_meta` header, then each turn from `task_started`. */
export const codexTurn: Parse = (head, records, session, whole) => {
  const meta = head?.payload as Record | undefined;
  if (head?.type !== "session_meta" || meta?.id !== session) return undefined;
  const start = lastIndex(
    records,
    (r) =>
      r.type === "event_msg" && (r.payload as Record)?.type === "task_started",
  );
  if (start < 0 && whole) return [];
  return records.slice(start + 1).flatMap((record) => {
    const p = record.payload as Record | undefined;
    if (record.type !== "response_item" || !p) return [];
    if (p.type === "message" && (p.role === "user" || p.role === "assistant"))
      return entry(
        p.role,
        (Array.isArray(p.content) ? p.content : [])
          .flatMap((part: Record) =>
            (part.type === "input_text" || part.type === "output_text") &&
            typeof part.text === "string"
              ? [part.text]
              : [],
          )
          .join("\n"),
      );
    if (p.type === "function_call" || p.type === "custom_tool_call")
      return entry("tool_call", {
        name: p.name,
        input: p.input ?? p.arguments,
      });
    if (
      p.type === "function_call_output" ||
      p.type === "custom_tool_call_output"
    )
      return entry("tool_result", p.output);
    return [];
  });
};

/** Claude Code transcripts: user and assistant records tagged with their
 * session, the turn from the latest prompt that isn't a tool result. */
export const claudeTurn: Parse = (_head, records, session, whole) => {
  const tagged =
    records[lastIndex(records, (r) => typeof r.sessionId === "string")];
  if (tagged?.sessionId !== session) return undefined;
  const messages = records.filter(
    (r) =>
      (r.type === "user" || r.type === "assistant") &&
      !r.isSidechain &&
      r.message &&
      typeof r.message === "object",
  );
  const content = (r: Record) => (r.message as Record).content;
  const start = lastIndex(messages, (r) => {
    const c = content(r);
    return (
      r.type === "user" &&
      !r.isMeta &&
      (typeof c === "string" ||
        (Array.isArray(c) && !c.some((b: Record) => b?.type === "tool_result")))
    );
  });
  if (start < 0 && whole) return [];
  return messages.slice(Math.max(start, 0)).flatMap((record) => {
    const role = record.type as "user" | "assistant";
    const c = content(record);
    if (typeof c === "string") return entry(role, c);
    return (Array.isArray(c) ? c : []).flatMap((block: Record) =>
      block?.type === "text"
        ? entry(role, block.text)
        : block?.type === "tool_use"
          ? entry("tool_call", { name: block.name, input: block.input })
          : block?.type === "tool_result"
            ? entry(
                "tool_result",
                Array.isArray(block.content)
                  ? block.content
                      .flatMap((part: Record) =>
                        part?.type === "text" && typeof part.text === "string"
                          ? [part.text]
                          : [],
                      )
                      .join("\n")
                  : block.content,
              )
            : [],
    );
  });
};
