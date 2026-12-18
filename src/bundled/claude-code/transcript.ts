// A conversation's Claude Code session, read from the transcript Claude Code
// keeps on this computer and shown in the host's turn-transcript model. Claude
// Code owns the file; nothing here writes or keeps it.
import { isMessageTool } from "../../buzz-mcp/session-tools";
import { readEventBody } from "../../features/agent-harness/turn-records";
import {
  postedAs,
  promptEventIds,
  promptMessage,
  promptSections,
  sentEventIds,
  STEER,
  type ToolItem,
  type Transcript,
  type TranscriptItem,
  type TranscriptTurn,
} from "../../features/agents/activity-transcript";
import { readProject, type Start } from "./history";
import { type ClaudeNative, until } from "./native";

/** The latest turns shown; the file keeps the rest. */
export const TURN_LIMIT = 50;
/** A conversation's transcript, and why some of its sessions may be missing
 * when the history could not all be searched. */
export type ClaudeTranscript = Transcript & {
  more: boolean;
  incomplete?: string;
};

/** The last complete working turn and file boundary from an accepted read. */
export type WorkingPoll = {
  cursor?: { path: string; offset: number; turn: TranscriptTurn; last: number };
};

type Json = Record<string, unknown>;
/** A person's display name, if known. */
type Names = (pubkey: string) => string | undefined;
/** One session file's conversation. */
type Session = Readonly<{
  sessionId: string;
  channelId: string;
  root?: string;
}>;
/** A conversation to read: the agent's sessions for its thread or channel,
 * including the one this build of the app saved, if any. */
export type Conversation = Readonly<{
  /** The agent's membership key, as its turn prompts name it. */
  agent: string;
  sessionId?: string;
  community?: true;
  channelId: string;
  root?: string;
  /** Sessions saved for the agent's other conversations. One copied from
   * this conversation's session opens with its first prompt, yet is not this
   * conversation's to show. */
  elsewhere?: ReadonlySet<string>;
}>;

const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const str = (value: unknown) => (typeof value === "string" ? value : "");
const blocks = (value: unknown) =>
  (Array.isArray(value) ? value : []).flatMap((block) => {
    const entry = object(block);
    return entry ? [entry] : [];
  });
/** Whether the tool is one of Buzz's own that posts a message. */
const postsMessage = (name: string) =>
  name.startsWith("mcp__buzz__") &&
  isMessageTool(name.slice("mcp__buzz__".length));
const text = (value: unknown) =>
  typeof value === "string"
    ? value
    : blocks(value)
        .map((block) => str(block.text))
        .filter(Boolean)
        .join("\n");
const KINDS: Record<string, string> = {
  Bash: "execute",
  Read: "read",
  Edit: "edit",
  Write: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Grep: "search",
  Glob: "search",
  WebFetch: "fetch",
  WebSearch: "fetch",
};

/** A Buzz prompt, or a steer, as the turn's opening item. */
function prompt(
  id: string,
  at: number,
  raw: string,
  name?: Names,
): {
  item: Extract<TranscriptItem, { type: "prompt" }>;
  hasMessage: boolean;
} {
  let sections = promptSections(raw);
  const steer = sections.find((section) => section.tag === STEER);
  // An older steer wraps a whole turn.
  if (steer && !readEventBody(steer.body))
    sections = promptSections(steer.body);
  const { text, author, authorPubkey } = promptMessage(sections, name);
  return {
    item: {
      id,
      at,
      type: "prompt",
      text: text || raw,
      ...(author ? { author } : {}),
      ...(authorPubkey ? { authorPubkey } : {}),
      sections,
      steer: !!steer,
    },
    hasMessage: !!(text || author || authorPubkey),
  };
}

export { withNotices } from "../../features/agents/activity-transcript";

/** Transcript lines as turns, each opened by a prompt. Claude Code records
 * some Buzz steers as queued-command attachments within the active turn. */
export function claudeTurns(
  file: string,
  conversation: Session,
  working: boolean,
  name?: Names,
  tail?: { uncertain: boolean; last?: number; opener?: number },
  prior?: TranscriptTurn,
): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  const tools = new Map<string, ToolItem>();
  /** Messages sent with send, until their result says whether they were posted. */
  const sends = new Map<
    string,
    {
      turn: TranscriptTurn;
      message: { posted?: boolean; messageId?: string };
    }
  >();
  if (prior) {
    const items = prior.items.map((item) => {
      if (item.type !== "tool" || item.status !== "in_progress") return item;
      const copy = { ...item };
      tools.set(copy.toolCallId, copy);
      return copy;
    });
    turns.push({ ...prior, items });
  }
  let last = tail?.last ?? 0;
  let position = 0;
  const turn = (id: string, at: number, partial: boolean) => {
    const current = turns.at(-1);
    if (current) current.endedAt = Math.max(last, current.startedAt);
    const next: TranscriptTurn = {
      turnId: id,
      channelId: conversation.channelId,
      threadRootId: conversation.root ?? null,
      triggeringEventIds: [],
      sessionId: conversation.sessionId,
      newSession: false,
      config: [],
      startedAt: at,
      partial,
      items: [],
    };
    turns.push(next);
    return next;
  };
  for (const line of file.split("\n")) {
    const start = position;
    position += line.length + 1;
    let entry: Json | undefined;
    try {
      entry = object(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry || entry.isSidechain || entry.isMeta) continue;
    const id = str(entry.uuid);
    if (!id) continue;
    const timestamp = Date.parse(str(entry.timestamp));
    const at = timestamp || last;
    if (entry.type === "attachment") {
      const attachment = object(entry.attachment);
      if (attachment?.type !== "queued_command") continue;
      const { item, hasMessage } = prompt(id, at, str(attachment.prompt), name);
      if (item.steer && hasMessage) {
        (turns.at(-1) ?? turn(id, at, true)).items.push(item);
        last = at;
      }
      continue;
    }
    const message = object(entry.message);
    if (!message || (entry.type !== "user" && entry.type !== "assistant"))
      continue;
    const results = blocks(message.content).filter(
      (block) => block.type === "tool_result",
    );
    if (entry.type === "user" && !results.length) {
      const { item } = prompt(id, at, text(message.content), name);
      const current = item.steer ? turns.at(-1) : undefined;
      if (tail && (!timestamp || (item.steer && (!current || current.partial))))
        tail.uncertain = true;
      if (tail && !current) tail.opener = start;
      (current ?? turn(id, at, false)).items.push(item);
      last = at;
      continue;
    }
    const current = turns.at(-1) ?? turn(id, at, true);
    last = at;
    for (const result of results) {
      const sent = sends.get(str(result.tool_use_id));
      if (sent && !result.is_error)
        Object.assign(sent.message, postedAs(text(result.content)));
      else if (sent) {
        sent.turn.items.push({
          id: `${id}:${str(result.tool_use_id)}`,
          at,
          type: "status",
          text: `The message above was not posted: ${text(result.content)}`,
        });
      }
      const tool = tools.get(str(result.tool_use_id));
      if (!tool) {
        if (tail && !sent && !current.partial) tail.uncertain = true;
        continue;
      }
      tool.output = text(result.content);
      tool.status = result.is_error ? "failed" : "completed";
      tool.completedAt = at;
    }
    blocks(message.content).forEach((block, index) => {
      const key = `${id}:${index}`;
      if (block.type === "text" && str(block.text).trim())
        current.items.push({
          id: key,
          at,
          type: "message",
          text: str(block.text),
        });
      else if (block.type === "thinking" && str(block.thinking).trim())
        current.items.push({
          id: key,
          at,
          type: "thought",
          text: str(block.thinking),
        });
      else if (block.type === "tool_use") {
        const name = str(block.name);
        const input = object(block.input) ?? {};
        if (postsMessage(name) && str(input.text).trim()) {
          const message: TranscriptItem & { posted?: boolean } = {
            id: key,
            at,
            type: "message",
            text: str(input.text),
          };
          current.items.push(message);
          sends.set(str(block.id), { turn: current, message });
          return;
        }
        const path = str(input.file_path) || str(input.path);
        const tool: ToolItem = {
          id: key,
          at,
          type: "tool",
          toolCallId: str(block.id),
          // MCP tools as Codex names them: buzz.read, not mcp__buzz__read.
          title: str(input.command) || name.replace(/^mcp__(.+?)__/, "$1."),
          kind: KINDS[name] ?? "other",
          status: "in_progress",
          input: JSON.stringify(input, null, 2),
          output: "",
          diffs: [],
          paths: path ? [path] : [],
          truncated: false,
        };
        tools.set(tool.toolCallId, tool);
        current.items.push(tool);
      }
    });
  }
  const current = turns.at(-1);
  if (current && !working) current.endedAt = Math.max(last, current.startedAt);
  // A session file holds the whole session, from its start.
  if (tail) tail.last = last;
  if (!prior && turns[0] && !turns[0].partial) turns[0].newSession = true;
  return turns;
}

/** Claude Code's project folder name for a working directory. Longer paths
 * get a hash suffix this does not reproduce, so they are not found. */
export const projectName = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");
const PROJECT_NAME_LIMIT = 200;

/** Whether a session file was started for `conversation`: its first prompt
 * names the same agent, channel and, for a thread session, thread root.
 * Prompts from before agents were named match any agent. */
export function startedFor(file: string, conversation: Conversation) {
  for (const line of file.split("\n")) {
    let entry: Json | undefined;
    try {
      entry = object(JSON.parse(line));
    } catch {
      continue;
    }
    if (entry?.type !== "user" || entry.isMeta || entry.isSidechain) continue;
    const context = promptSections(text(object(entry.message)?.content)).find(
      (section) => section.tag === "context",
    )?.body;
    if (!context) return false;
    const field = (name: string) =>
      context.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1];
    const agent = field("Agent");
    return (
      (agent === undefined || agent === conversation.agent) &&
      (conversation.community
        ? field("Session scope") === "community"
        : field("Session scope") !== "community" &&
          !!field("Channel")?.endsWith(`(#${conversation.channelId})`)) &&
      (conversation.community ||
        (conversation.root
          ? field("Session scope") === "thread" &&
            field("Thread root") === conversation.root
          : field("Session scope") !== "thread"))
    );
  }
  return false;
}

/** Where the session file `file` is cut for a copy of it that ends at Buzz
 * event `event`: the uuid of the record Claude Code continues a copy from
 * (its `--resume-session-at`). It is the last one, of the turn the event
 * began, steered or was posted in, that leaves no tool call unanswered: a
 * reply, or the result of the turn's last call, which is where a message
 * marked final ends its turn. A message asked again belongs to its latest
 * turn that has one, as the attempt that answered. Undefined when the file
 * names no such event, or no turn of it has such a record yet. */
export function forkPoint(file: string, event: string): string | undefined {
  /** Where the latest earlier turn that has the event is cut. */
  let cut: string | undefined;
  /** Where the turn being read is cut, and whether it has the event. */
  let last: string | undefined;
  let found = false;
  /** Its tool calls that have no result yet, and those that post a message:
   * only their results say what was posted. */
  const calls = new Set<string>();
  const sends = new Set<string>();
  for (const line of file.split("\n")) {
    let entry: Json | undefined;
    try {
      entry = object(JSON.parse(line));
    } catch {
      continue;
    }
    // A compaction's summary is a user record that no one sent: the turn it
    // was written in goes on after it.
    if (
      !entry ||
      entry.isSidechain ||
      entry.isMeta ||
      entry.isCompactSummary ||
      !str(entry.uuid)
    )
      continue;
    if (entry.type === "attachment") {
      const attachment = object(entry.attachment);
      if (
        attachment?.type === "queued_command" &&
        names(str(attachment.prompt), event)
      )
        found = true;
      continue;
    }
    const message = object(entry.message);
    if (!message) continue;
    if (entry.type === "assistant") {
      for (const block of blocks(message.content)) {
        if (block.type !== "tool_use") continue;
        calls.add(str(block.id));
        const name = str(block.name);
        if (postsMessage(name)) sends.add(str(block.id));
      }
      if (!calls.size) last = str(entry.uuid);
      continue;
    }
    if (entry.type !== "user") continue;
    const results = blocks(message.content).filter(
      (block) => block.type === "tool_result",
    );
    if (results.length) {
      for (const result of results) calls.delete(str(result.tool_use_id));
      if (
        results.some(
          (result) =>
            !result.is_error &&
            sends.has(str(result.tool_use_id)) &&
            sentEventIds(text(result.content)).includes(event),
        )
      )
        found = true;
      if (!calls.size) last = str(entry.uuid);
      continue;
    }
    const prompt = text(message.content);
    const steer = promptSections(prompt).some(({ tag }) => tag === STEER);
    // A prompt that is no steer opens the next turn, which ends the one before.
    if (!steer) {
      if (found && last) cut = last;
      last = undefined;
      found = false;
      calls.clear();
      sends.clear();
    }
    if (names(prompt, event)) found = true;
  }
  return (found && last) || cut;
}

/** Whether a prompt is for `event`, itself or within an older steer. */
function names(prompt: string, event: string): boolean {
  const sections = promptSections(prompt);
  if (promptEventIds(sections).includes(event)) return true;
  const steer = sections.find(({ tag }) => tag === STEER);
  return !!steer && promptEventIds(promptSections(steer.body)).includes(event);
}

/** Whether the index says a session was started for `conversation`. Its
 * fields come from the first line naming any, which `startedFor` checks is
 * the first prompt once the file is read. */
const indexedFor = (start: Start, conversation: Conversation) =>
  (start.agent === undefined || start.agent === conversation.agent) &&
  (conversation.community
    ? start.scope === "community"
    : start.scope !== "community" &&
      start.channelId === conversation.channelId &&
      (conversation.root
        ? start.scope === "thread" && start.root === conversation.root
        : start.scope !== "thread"));

/** How long finding the agent's workspace may take. */
const WORKSPACE_TIMEOUT_MS = 10_000;

/** Where a conversation's sessions ran: the agent's workspace, found by
 * starting there, or the folder a plugin gave the conversation, kept already
 * resolved, so it is never visited: that would create a removed one again. */
export type SessionsPlace = string | Readonly<{ folder: string }>;

/** The Claude Code project directory name for the agent's workspace, or
 * undefined when it is too long to be one. */
export async function workspaceProject(
  native: ClaudeNative,
  workspace: SessionsPlace,
  signal: AbortSignal,
) {
  if (typeof workspace !== "string") return limited(workspace.folder);
  return limited(
    await until(
      native.workspace(workspace).catch(() => {
        throw new Error(FIND_WORKSPACE);
      }),
      signal,
      WORKSPACE_TIMEOUT_MS,
      FIND_WORKSPACE,
    ),
  );
}
const FIND_WORKSPACE = "Could not find the agent's workspace";
const limited = (directory: string) => {
  const project = projectName(directory);
  return project.length > PROJECT_NAME_LIMIT ? undefined : project;
};

/** MiB per page of a session too large to read whole, under its 50 MB. */
const PAGE_MIB = 32;
/** Pages read of one session at most, so a few huge turns or a record with
 * no end cannot hold more than this in memory; older lines are left. */
const PAGE_BUDGET = 2;
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** A session file's size in bytes. */
async function sizeOf(native: ClaudeNative, path: string, signal: AbortSignal) {
  const size = await until(native.size(path, PROJECTS), signal);
  if (!(size > 0)) throw new Error(`Could not read ${path}`);
  return size;
}
/** `count` MiB of `path` from MiB `from`. */
const readPage = (
  native: ClaudeNative,
  path: string,
  signal: AbortSignal | undefined,
  from: number,
  count: number,
) =>
  until(
    native.readPage(path, PROJECTS, from * MIB, (from + count) * MIB),
    signal,
  );

/** MiB read from the end of a session for its latest turns. */
const LATEST_MIB = 2;
const MIB = 1 << 20;
const PROJECTS = "~/.claude/projects";

/** Each workspace's project, found once for the latest-turn reads. */
const projects = new Map<string, string | undefined>();

/** How often a session whose latest turn is larger than {@link LATEST_MIB}
 * MiB is read in full instead. */
export const OVERSIZED_READ_MS = 30_000;
/** When each such session was last left to a full read. */
const oversized = new Map<string, number>();

async function readTail(
  native: ClaudeNative,
  path: string,
  signal: AbortSignal,
  size: number,
  from = Math.max(0, Math.ceil(size / MIB) - LATEST_MIB),
  count = LATEST_MIB,
) {
  const bytes = await readPage(native, path, signal, from, count);
  const start = from ? bytes.indexOf(10) + 1 : 0;
  return {
    from,
    bytes,
    get text() {
      return from && !start ? undefined : decode(bytes.subarray(start));
    },
  };
}

export async function readTranscriptPreview(
  native: ClaudeNative,
  workspace: SessionsPlace,
  conversation: Conversation,
  working: boolean,
  signal: AbortSignal,
  nameOf?: Names,
) {
  const { sessionId, channelId, root } = conversation;
  if (!sessionId || !/^[\w-]+$/.test(sessionId)) return undefined;
  try {
    const project = await workspaceProject(native, workspace, signal);
    if (!project) return undefined;
    const path = `./${project}/${sessionId}.jsonl`;
    const size = await sizeOf(native, path, signal);
    if (size <= LATEST_MIB * (1 << 20)) return undefined;
    const { from, text } = await readTail(native, path, signal, size);
    signal.throwIfAborted();
    if (!text) return undefined;
    const boundary = { uncertain: false };
    const turns = claudeTurns(
      text,
      { sessionId, channelId, ...(root ? { root } : {}) },
      working,
      nameOf,
      boundary,
    );
    const first = turns[0];
    if (
      boundary.uncertain ||
      (first?.partial &&
        first.items.some((item) => item.type === "prompt" && item.steer))
    )
      return undefined;
    const whole = turns.filter((turn) => !turn.partial);
    const firstWhole = whole[0];
    if (
      !firstWhole ||
      whole.some(
        (turn, index) => turn.startedAt < (whole[index - 1]?.startedAt ?? 0),
      )
    )
      return undefined;
    if (from) firstWhole.newSession = false;
    return {
      turns: whole.slice(-TURN_LIMIT),
      more: true,
    } satisfies ClaudeTranscript;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

/** The whole turns in the last {@link LATEST_MIB} MiB of the conversation's
 * saved session, oldest first; undefined with no saved session. While a turn
 * is larger than that, none, so what is shown stays, except undefined every
 * {@link OVERSIZED_READ_MS} to read it in full. The same fallback recovers
 * delivered steers when the window omits their turn's opening prompt. */
export async function readLatestTurns(
  native: ClaudeNative,
  workspace: SessionsPlace,
  conversation: Conversation,
  working: boolean,
  signal: AbortSignal,
  nameOf?: Names,
  poll?: WorkingPoll,
): Promise<TranscriptTurn[] | undefined> {
  // A folder's project is known without a lookup to keep.
  if (typeof workspace === "string" && !projects.has(workspace))
    projects.set(workspace, await workspaceProject(native, workspace, signal));
  const project =
    typeof workspace === "string"
      ? projects.get(workspace)
      : await workspaceProject(native, workspace, signal);
  const { sessionId } = conversation;
  if (!project || !sessionId) return undefined;
  const path = `./${project}/${sessionId}.jsonl`;
  const size = await sizeOf(native, path, signal);
  const cursor = working && poll?.cursor;
  if (cursor) {
    if (path !== cursor.path || size < cursor.offset) return undefined;
    if (size === cursor.offset) return [];
    const page = Math.floor(cursor.offset / MIB);
    const count = Math.ceil(size / MIB) - page;
    if (count > PAGE_MIB) return undefined;
    const { bytes } = await readTail(native, path, signal, size, page, count);
    const start = cursor.offset - page * MIB;
    if (bytes.length < start) return undefined;
    const end = bytes.lastIndexOf(10) + 1;
    if (end <= start) return [];
    const state = { uncertain: false, last: cursor.last };
    const turns = claudeTurns(
      decode(bytes.subarray(start, end)),
      { ...conversation, sessionId },
      true,
      nameOf,
      state,
      cursor.turn,
    );
    const turn = turns[0];
    if (state.uncertain || turns.length !== 1 || !turn) return undefined;
    poll.cursor = { path, offset: page * MIB + end, turn, last: state.last };
    return turns;
  }
  const { from, text } = await readTail(native, path, signal, size);
  const tooLarge = () => {
    if (!working) return undefined;
    const last = oversized.get(path);
    if (last !== undefined && Date.now() - last < OVERSIZED_READ_MS) return [];
    oversized.set(path, Date.now());
    return undefined;
  };
  if (text === undefined) return tooLarge();
  const boundary = from && !working ? { uncertain: false } : undefined;
  const turns = claudeTurns(
    text,
    {
      sessionId,
      channelId: conversation.channelId,
      ...(conversation.root ? { root: conversation.root } : {}),
    },
    working,
    nameOf,
    boundary,
  );
  if (boundary?.uncertain) return undefined;
  const first = turns[0];
  const whole = turns.filter((turn) => !turn.partial);
  if (
    from &&
    (!whole.length ||
      (first?.partial &&
        first.items.some((item) => item.type === "prompt" && item.steer)))
  ) {
    const fallback = tooLarge();
    if (!fallback || !whole.length) return fallback;
  } else {
    oversized.delete(path);
  }
  if (from && whole[0]) whole[0].newSession = false;
  return whole;
}

/** A session file in `~/.claude/projects`. One too large to read whole is
 * read a page at a time from its end, until `enough` of its latest lines are
 * read, its start is or `PAGE_BUDGET` pages are; `cut` says older ones were
 * left. Its `start` is the session's first lines even then, which say whose
 * conversation it is. */
async function readSession(
  native: ClaudeNative,
  path: string,
  signal: AbortSignal,
  enough: (text: string) => boolean,
) {
  try {
    const bytes = await until(native.readFile(path, PROJECTS), signal);
    const text = decode(bytes);
    return { text, end: bytes.length, cut: false, start: async () => text };
  } catch (error) {
    signal.throwIfAborted();
    if (!/larger than 50 MB/.test(error instanceof Error ? error.message : ""))
      throw error;
  }
  const size = await sizeOf(native, path, signal);
  let page = Math.floor((size - 1) / (PAGE_MIB << 20));
  let text = "";
  let end = 0;
  // A page starts partway through a line, which ends the page before it.
  let rest = new Uint8Array();
  for (let pages = 1; page >= 0; page--, pages++) {
    const chunk = await readPage(
      native,
      path,
      signal,
      page * PAGE_MIB,
      PAGE_MIB,
    );
    if (pages === 1) end = page * (PAGE_MIB << 20) + chunk.length;
    const bytes = new Uint8Array(chunk.length + rest.length);
    bytes.set(chunk);
    bytes.set(rest, chunk.length);
    const line = page ? bytes.indexOf(10) + 1 || bytes.length : 0;
    rest = bytes.subarray(0, line);
    text = decode(bytes.subarray(line)) + text;
    if (pages >= PAGE_BUDGET || enough(text)) break;
  }
  const cut = page > 0;
  return {
    text,
    end,
    cut,
    start: async () =>
      cut ? decode(await readPage(native, path, signal, 0, 4)) : text,
  };
}

/** Where session `sessionId`, which ran in `workspace`, is cut for a copy
 * that ends at Buzz event `event` (`forkPoint`). Undefined when this computer
 * has no file for it, or the event is not in what could be read of it. */
export async function readForkPoint(
  native: ClaudeNative,
  workspace: SessionsPlace,
  sessionId: string,
  event: string,
  signal: AbortSignal,
) {
  const project = await workspaceProject(native, workspace, signal);
  if (!project || !/^[\w-]+$/.test(sessionId)) return undefined;
  try {
    const file = await readSession(
      native,
      `./${project}/${sessionId}.jsonl`,
      signal,
      (text) => !!forkPoint(text, event),
    );
    return forkPoint(file.text, event);
  } catch (error) {
    signal.throwIfAborted();
    if (/no such file/i.test(error instanceof Error ? error.message : ""))
      return undefined;
    throw error;
  }
}

/** The title Claude Code generated for a session (its latest `ai-title`
 * record), or undefined before it has one. */
export async function readSessionTitle(
  native: ClaudeNative,
  workspace: SessionsPlace,
  sessionId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const project = await workspaceProject(native, workspace, signal);
  if (!project || !/^[\w-]+$/.test(sessionId)) return undefined;
  let file: string;
  try {
    ({ text: file } = await readSession(
      native,
      `./${project}/${sessionId}.jsonl`,
      signal,
      (text) => text.includes('"ai-title"'),
    ));
  } catch (error) {
    signal.throwIfAborted();
    if (/no such file/i.test(error instanceof Error ? error.message : ""))
      return undefined;
    throw error;
  }
  let title: string | undefined;
  for (const line of file.split("\n")) {
    if (!line.includes('"ai-title"')) continue;
    try {
      const record = object(JSON.parse(line));
      const value = str(record?.aiTitle).trim();
      if (record?.type === "ai-title" && value) title = value;
    } catch {
      // A partial last line is still being written.
    }
  }
  return title;
}

/** The conversation's transcript across its sessions, or undefined when this
 * computer has no file for it: deleted, or started in a workspace the agent
 * no longer uses. */
export async function readTranscript(
  native: ClaudeNative,
  workspace: SessionsPlace,
  conversation: Conversation,
  working: boolean,
  signal: AbortSignal,
  nameOf?: Names,
  poll?: WorkingPoll,
): Promise<ClaudeTranscript | undefined> {
  const project = await workspaceProject(native, workspace, signal);
  if (!project) return undefined;
  const saved = conversation.sessionId && `${conversation.sessionId}.jsonl`;
  // The agent starts a new session when it cannot resume one, e.g. in
  // another build of the app, which keeps its own saved sessions. A failed
  // listing still finds the saved one, and a partly failed search the
  // sessions it did search; the transcript says it may be missing some.
  let failure: unknown;
  const starts = await readProject(native, project).then(
    (state) => {
      failure = state.incomplete;
      return state.starts;
    },
    (error: unknown) => {
      failure = error;
      return new Map<string, Start>();
    },
  );
  const names = new Set([
    ...(saved ? [saved] : []),
    ...[...starts]
      .filter(([, start]) => indexedFor(start, conversation))
      .map(([name]) => name)
      .filter(
        (name) => !conversation.elsewhere?.has(name.slice(0, -".jsonl".length)),
      ),
  ]);
  signal.throwIfAborted();
  const turns: TranscriptTurn[] = [];
  let found = false;
  let cut = false;
  // A cut session's older turns are left, so other sessions' turns before its
  // first kept one would leave a gap; the transcript starts there instead.
  let since = Number.NEGATIVE_INFINITY;
  for (const name of names) {
    const session = {
      sessionId: name.slice(0, -".jsonl".length),
      channelId: conversation.channelId,
      ...(conversation.root ? { root: conversation.root } : {}),
    };
    let file: Awaited<ReturnType<typeof readSession>>;
    try {
      // Project names start with `-`; GNU base64 would read one as options.
      file = await readSession(
        native,
        `./${project}/${name}`,
        signal,
        (text) => claudeTurns(text, session, false).length > TURN_LIMIT,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (/no such file/i.test(error instanceof Error ? error.message : ""))
        continue;
      throw error;
    }
    if (name !== saved && !startedFor(await file.start(), conversation))
      continue;
    found = true;
    const state =
      working && name === saved && poll && file.text.endsWith("\n")
        ? { uncertain: false, last: 0, opener: -1 }
        : undefined;
    const own = claudeTurns(
      file.text,
      session,
      working && name === saved,
      nameOf,
      state,
    );
    const active = own.at(-1);
    if (poll && state && state.opener >= 0 && active && !active.partial) {
      const from = Math.ceil(file.end / MIB) - LATEST_MIB;
      const room = file.end - from * MIB;
      if (
        from > 0 &&
        (file.text.length - state.opener >= room ||
          new TextEncoder().encode(file.text.slice(state.opener)).length >=
            room)
      ) {
        poll.cursor = {
          path: `./${project}/${name}`,
          offset: file.end,
          turn: active,
          last: state.last,
        };
        oversized.delete(poll.cursor.path);
      }
    }
    cut ||= file.cut;
    if (file.cut) {
      // Its first kept turn did not start the session, and with none kept
      // (one record larger than the budget) nothing older is contiguous.
      if (own[0]) own[0].newSession = false;
      since = Math.max(since, own[0]?.startedAt ?? Number.POSITIVE_INFINITY);
    }
    turns.push(...own);
  }
  // Nothing found is no transcript only when every file was searched.
  if (!found) {
    if (failure) throw failure;
    return undefined;
  }
  const kept = turns
    .filter((turn) => turn.startedAt >= since)
    .sort((a, b) => a.startedAt - b.startedAt);
  return {
    turns: kept.slice(-TURN_LIMIT),
    more: cut || turns.length > TURN_LIMIT,
    ...(failure
      ? {
          incomplete:
            failure instanceof Error ? failure.message : String(failure),
        }
      : {}),
  };
}
