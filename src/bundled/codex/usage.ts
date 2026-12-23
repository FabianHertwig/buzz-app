// The token use of an agent's Codex threads, read from the rollout files Codex
// keeps on this computer. Codex owns the files; nothing here writes them.
// What each thread said is kept, while the app runs and in the usage cache
// across restarts, so a later read opens only the rollouts of threads Codex
// updated since, and a changed rollout from where its last read stopped while
// it has only grown, as Codex appends to it.
import { readEventBody } from "../../features/agent-harness/turn-records";
import {
  EVENT_TAGS,
  promptSections,
} from "../../features/agents/activity-transcript";
import type {
  SessionUsage,
  UsageObservation,
} from "../../features/agents/service";
import {
  limited,
  reportUsage,
  revisions,
  type UsageCache,
  withRevision,
} from "../../features/agents/session-usage";
import type { Host, HostFileStat } from "../../features/host/service";
import {
  readGrowing,
  type TranscriptTails,
} from "../../features/agents/transcript-tail";
import { PROCESS_LIMIT } from "../../features/host/service";
import { READ_LIMIT } from "../../buzz-mcp/app-client";
import type { AppServer, Spawn } from "./rpc";
import { withServer } from "./transcript";

type Json = Record<string, unknown>;
type Thread = {
  id: string;
  path: string | null;
  updatedAt: number;
  /** Whether Codex is running a turn on it now, as `thread/list` reports. */
  status?: { type?: string };
};
/** Files read at once, by every agent's read together: the app refuses more
 * than 16 native reads at a time, and Claude's usage reads take 8. */
const READERS = 4;
const PAGE_BYTES = 4 << 20;
/** How long after Codex last updated a thread its rollout is read again:
 * Codex keeps the time to the second, so a line written in the same second as
 * a read would leave the time unchanged. */
const SETTLE_MS = 2_000;

/** A thread's usage as a read left it, and the update times it was read at. */
type Read = Readonly<{
  stamp: string;
  session?: SessionUsage | undefined;
  /** Loaded from the usage cache rather than read from disk in this run. */
  cached?: true | undefined;
}>;
/** Per host and agent, by thread id; a plugin that reloads starts over. */
const cache = new WeakMap<Spawn, Map<string, Map<string, Read>>>();
const reader = limited(READERS);
/** Waited reads make room one at a time, each holding its turn until its server
 * exits: the next then takes the place it freed instead of stopping another
 * idle chat. */
const roomTurn = limited(1);
const HARNESS = "codex";

const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const str = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
const text = (content: unknown) =>
  (Array.isArray(content) ? content : [])
    .map((part) => str(object(part)?.text))
    .join("\n");

/** A response's tokens, from the names its record uses. Codex counts the
 * cached part in the input. */
function responseTokens(
  usage: Json,
  names: Readonly<
    Record<"prompt" | "cacheRead" | "cacheWrite" | "output", string>
  >,
): UsageObservation["tokens"] {
  const prompt = count(usage[names.prompt]);
  const cacheRead = count(usage[names.cacheRead]);
  const cacheWrite = count(usage[names.cacheWrite]);
  const output = count(usage[names.output]);
  return {
    // The uncached input is known only with both cache counts; keep the
    // prompt total when either is absent so models that do not price the
    // missing count still price every prompt token.
    ...(prompt !== undefined &&
    cacheRead !== undefined &&
    cacheWrite !== undefined
      ? { input: Math.max(0, prompt - cacheRead - cacheWrite) }
      : prompt !== undefined
        ? { prompt }
        : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

/** Reports `agent`'s latest response on `model`, from the `last` of
 * `thread/tokenUsage/updated`, which has no response id. */
export function reportResponse(agent: string, model: string, last: unknown) {
  const usage = object(last);
  if (usage)
    reportUsage(agent, {
      at: Date.now(),
      model,
      tokens: responseTokens(usage, {
        prompt: "inputTokens",
        cacheRead: "cachedInputTokens",
        cacheWrite: "cacheWriteInputTokens",
        output: "outputTokens",
      }),
    });
}

/** Where Buzz started the thread, and what was asked, from its first prompt. */
function buzzStart(prompt: string) {
  const sections = promptSections(prompt);
  let context: Json | undefined;
  try {
    context = object(
      JSON.parse(sections.find((part) => part.tag === "context")?.body ?? ""),
    );
  } catch {
    return undefined;
  }
  const channelId = str(context?.channel_id);
  if (
    !channelId &&
    !(context?.session_scope === "community" && str(context.agent))
  )
    return undefined;
  // Before agents joined several communities, every thread was its home's.
  const agent = str(context?.agent) || undefined;
  const root = str(context?.session_thread);
  // Its event's request, else an older input's bare `Request:` line.
  let request = sections
    .map(({ tag, body }) =>
      EVENT_TAGS.has(tag) ? readEventBody(body)?.request : undefined,
    )
    .find((value) => value !== undefined);
  if (request === undefined)
    for (const { body } of sections) {
      const quoted = /^Request: (".*")$/m.exec(body)?.[1];
      if (!quoted) continue;
      try {
        request = str(JSON.parse(quoted));
      } catch {}
      break;
    }
  const title = request?.split("\n")[0]?.trim() ?? "";
  return {
    agent,
    place: {
      ...(channelId ? { channelId } : {}),
      ...(root ? { root } : {}),
      ...(title ? { title } : {}),
    },
  };
}

/** What a rollout's lines say, read in order: its model responses, and
 * whose it is: Buzz's agent's when its developer instructions open with the
 * agent's pubkey. */
type Responses = Readonly<{
  previous: Responses | undefined;
  observations: readonly UsageObservation[];
}>;
type Rollout = Readonly<{
  mine: boolean;
  start: ReturnType<typeof buzzStart>;
  model: string;
  first: number;
  last: number;
  unreadable: number;
  responses: Responses | undefined;
}>;
const UNREAD: Rollout = {
  mine: false,
  start: undefined,
  model: "",
  first: Number.POSITIVE_INFINITY,
  last: 0,
  unreadable: 0,
  responses: undefined,
};

/** `from` with the lines of `file` read on, for the agent with `pubkey`.
 * Codex records each response's tokens once. */
function readOn(from: Rollout, file: string, pubkey: string): Rollout {
  // A teammate's pubkey can appear in the team section; the agent's own
  // starts a line or immediately follows the single-part context tag.
  const identity = new RegExp(
    `^(?:<buzz[.]instructions>)?You are .* \\(pubkey ${pubkey}\\)`,
    "m",
  );
  let { mine, start, model, first, last, unreadable } = from;
  const observations: UsageObservation[] = [];
  const lines = file.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let entry: Json | undefined;
    try {
      entry = object(JSON.parse(line));
    } catch {
      // A partial last line is still being written.
      if (index < lines.length - 1) unreadable += 1;
      continue;
    }
    const payload = object(entry?.payload);
    const at = Date.parse(str(entry?.timestamp));
    if (!entry || !payload || !at) continue;
    first = Math.min(first, at);
    last = Math.max(last, at);
    if (entry.type === "turn_context") model = str(payload.model) || model;
    if (entry.type === "response_item" && payload.type === "message") {
      const prompt = text(payload.content);
      if (payload.role === "developer" && identity.test(prompt)) mine = true;
      if (payload.role === "user" && !start) start = buzzStart(prompt);
    }
    const usage = object(payload.usage);
    if (entry.type !== "token_usage_record" || !usage) continue;
    const requestId = str(payload.response_id);
    observations.push({
      ...(requestId ? { requestId } : {}),
      at,
      model: model || "codex",
      tokens: responseTokens(usage, {
        prompt: "input_tokens",
        cacheRead: "cached_input_tokens",
        cacheWrite: "cache_write_input_tokens",
        output: "output_tokens",
      }),
    });
  }
  if (
    !observations.length &&
    mine === from.mine &&
    start === from.start &&
    model === from.model &&
    first === from.first &&
    last === from.last &&
    unreadable === from.unreadable
  )
    return from;
  return {
    mine,
    start,
    model,
    first,
    last,
    unreadable,
    responses: observations.length
      ? { previous: from.responses, observations }
      : from.responses,
  };
}

/** A thread's usage from its rollout's reading and those of the subagent
 * threads it spawned (undefined when one's rollout is gone), when Buzz started
 * it for `agent` in this community: its threads in the agent's other
 * communities are theirs. */
function threadUsage(
  id: string,
  thread: Rollout,
  subagents: readonly (Rollout | undefined)[],
  agent: Readonly<{ key: string; pubkey: string }>,
): Omit<SessionUsage, "revision"> | undefined {
  if (!thread.mine || !thread.start || !thread.last) return undefined;
  if ((thread.start.agent ?? agent.pubkey) !== agent.key) return undefined;
  const spent = subagents.filter((subagent) => subagent !== undefined);
  const all = [thread, ...spent];
  const gaps = subagents
    .filter((subagent) => subagent === undefined)
    .map(() => "A subagent’s rollout is gone");
  const unreadable = all.reduce((sum, read) => sum + read.unreadable, 0);
  if (unreadable)
    gaps.push(
      `${unreadable} rollout line${unreadable === 1 ? "" : "s"} unreadable`,
    );
  const observations: UsageObservation[] = [];
  for (const read of all) {
    const chunks: Responses[] = [];
    for (let chunk = read.responses; chunk; chunk = chunk.previous)
      chunks.push(chunk);
    for (const chunk of chunks.reverse())
      for (const observation of chunk.observations)
        observations.push(observation);
  }
  return {
    id,
    ...thread.start.place,
    startedAt: Math.min(...all.map((read) => read.first)),
    lastAt: Math.max(...all.map((read) => read.last)),
    gaps,
    observations,
  };
}

/** A thread's usage, with the subagent threads it spawned (undefined when
 * one's rollout is gone), when Buzz started it for `agent` in this
 * community. */
export function rolloutUsage(
  id: string,
  file: string,
  subagents: readonly (string | undefined)[],
  agent: Readonly<{ key: string; pubkey: string }>,
): Omit<SessionUsage, "revision"> | undefined {
  const read = (text: string) => readOn(UNREAD, text, agent.pubkey);
  return threadUsage(
    id,
    read(file),
    subagents.map((text) => (text === undefined ? undefined : read(text))),
    agent,
  );
}

/** Every thread `thread/list` finds with `params`, a page at a time,
 * newest update first. With `since`, paging stops at the first page that
 * ends before it, so a read lists only the period, not the agent's whole
 * history. */
async function list(rpc: AppServer, params: Json, since?: number) {
  const found: Thread[] = [];
  let cursor: string | null = null;
  do {
    const page: { data: Thread[]; nextCursor: string | null } =
      await rpc.request("thread/list", {
        ...params,
        // Without `modelProviders`, Codex lists only its default provider's
        // threads, which can leave out every thread the agent ran. Without
        // `useStateDbOnly`, it reads every rollout file before filtering.
        modelProviders: [],
        limit: 50,
        useStateDbOnly: true,
        // Codex sorts by update since 0.90, before it took `useStateDbOnly`.
        // One older lists by creation, so paging stops early there.
        sortKey: "updated_at",
        ...(cursor ? { cursor } : {}),
      });
    found.push(...page.data);
    const last = page.data.at(-1);
    const past = since !== undefined && !!last && last.updatedAt * 1000 < since;
    cursor = last && !past ? page.nextCursor : null;
  } while (cursor);
  return found;
}

/** The subagent threads `parent` spawned, and theirs. */
export async function spawned(
  rpc: AppServer,
  parent: string,
): Promise<Thread[]> {
  const children = await list(rpc, { parentThreadId: parent });
  const nested = await Promise.all(
    children.map((child) => spawned(rpc, child.id)),
  );
  return [...children, ...nested.flat()];
}

export type UsageHost = Readonly<{
  spawn: Spawn;
  readFile: NonNullable<Host["readFile"]>;
  /** Reads on from where a rollout's last read stopped, or pages a rollout
   * too large to read whole; without it, a changed rollout is read whole. */
  readFilePage?: Host["readFilePage"];
  /** Measures a rollout too large to read whole so its pages stop at one end
   * and detect replacement. */
  stat?: Host["stat"];
  /** Where what each thread said is kept across restarts. */
  usage?: UsageCache;
}>;

/** The agent a rollout is read for. */
type Agent = Readonly<{ pubkey: string }>;
type PagedStop = Readonly<{
  fileId: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  result: Rollout;
}>;
type PagedStops = Map<string, { stop?: PagedStop }>;
/** Per host, where the latest read of each rollout stopped, by agent: whose
 * a rollout is depends on whom it is read for. */
const tails = new WeakMap<Spawn, TranscriptTails<Rollout>>();
const pagedTails = new WeakMap<Spawn, PagedStops>();
const revised = revisions<SessionUsage | undefined>();

const decode = (bytes: Uint8Array, at: number) =>
  new TextDecoder("utf-8", { ignoreBOM: at > 0 }).decode(bytes);

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Where the latest reads of rollouts on `spawn` stopped, by `stopOf` their
 * path; of the agent's, only those of `threads` are kept. */
function stopsOf(spawn: Spawn, { pubkey }: Agent, threads: readonly Thread[]) {
  const stops = tails.get(spawn) ?? new Map();
  tails.set(spawn, stops);
  const paged = pagedTails.get(spawn) ?? new Map();
  pagedTails.set(spawn, paged);
  const stopOf = (path: string | null) => `${pubkey} ${path}`;
  const covered = new Set(threads.map(({ path }) => stopOf(path)));
  for (const map of [stops, paged])
    for (const key of map.keys())
      if (key.startsWith(stopOf("")) && !covered.has(key)) map.delete(key);
  return { stops, paged, stopOf };
}

/** Reads a rollout too large to read whole in pages up to its original size.
 * Reuses the previous snapshot only while file identity, size, and timestamps
 * are unchanged; any change rescans from byte 0 so edits in the consumed prefix
 * cannot survive as stale totals. Lines larger than `READ_LIMIT` are skipped
 * through their newline and reported as unreadable. */
async function readPages(
  stat: NonNullable<Host["stat"]>,
  readFilePage: NonNullable<Host["readFilePage"]>,
  paged: PagedStops,
  key: string,
  path: string,
  pubkey: string,
  signal: AbortSignal,
  initial?: HostFileStat,
): Promise<Rollout> {
  const previous = paged.get(key)?.stop;
  const entry: { stop?: PagedStop } = {};
  paged.set(key, entry);
  try {
    const before = initial ?? (await stat(path));
    signal.throwIfAborted();
    const { size, fileId, mtimeMs, ctimeMs } = before;
    if (
      previous &&
      fileId &&
      previous.fileId === fileId &&
      size === previous.size &&
      mtimeMs === previous.mtimeMs &&
      ctimeMs === previous.ctimeMs
    ) {
      if (paged.get(key) === entry) entry.stop = previous;
      return previous.result;
    }

    let state = UNREAD;
    const restChunks: Uint8Array[] = [];
    let restBytes = 0;
    let restOffset = 0;
    let skipping = false;

    const consume = (chunk: Uint8Array, offset: number) => {
      let slice = chunk;
      let at = offset;
      if (skipping) {
        const nl = slice.indexOf(10);
        if (nl < 0) return;
        state = { ...state, unreadable: state.unreadable + 1 };
        skipping = false;
        slice = slice.subarray(nl + 1);
        at += nl + 1;
        restOffset = at;
      }
      if (restBytes > 0 && slice.length > 0) {
        const first = slice.indexOf(10);
        if (first < 0) {
          if (restBytes + slice.length > READ_LIMIT) {
            restChunks.length = 0;
            restBytes = 0;
            skipping = true;
          } else {
            restChunks.push(slice.slice());
            restBytes += slice.length;
          }
          return;
        }
        if (restBytes + first > READ_LIMIT) {
          state = { ...state, unreadable: state.unreadable + 1 };
        } else {
          const part = slice.subarray(0, first + 1);
          restChunks.push(part);
          const line = concat(restChunks, restBytes + part.length);
          state = readOn(state, decode(line, restOffset), pubkey);
        }
        restChunks.length = 0;
        restBytes = 0;
        slice = slice.subarray(first + 1);
        at += first + 1;
        restOffset = at;
      }
      if (slice.length > 0) {
        const last = slice.lastIndexOf(10);
        if (last >= 0) {
          state = readOn(
            state,
            decode(slice.subarray(0, last + 1), at),
            pubkey,
          );
          slice = slice.subarray(last + 1);
          at += last + 1;
          restOffset = at;
        }
        if (slice.length > 0) {
          if (slice.length > READ_LIMIT) {
            skipping = true;
          } else {
            restChunks.push(slice.slice());
            restBytes = slice.length;
            restOffset = at;
          }
        }
      }
    };

    // Stop at the original end even if Codex is still appending.
    for (let offset = 0; offset < size; offset += PAGE_BYTES) {
      const end = Math.min(offset + PAGE_BYTES, size);
      const page = await readFilePage(path, offset, end);
      signal.throwIfAborted();
      if (page.size < size || page.bytes.length !== end - offset)
        throw new Error("Codex rollout shrank during the read");
      consume(page.bytes, offset);
    }
    // Each page reopens the file. Never attribute a replacement's or in-place
    // rewrite's records to the agent identified on an earlier page.
    if (size > PAGE_BYTES) {
      const after = await stat(path);
      signal.throwIfAborted();
      if (
        after.fileId !== fileId ||
        after.size < size ||
        (after.size === size &&
          (after.mtimeMs !== mtimeMs || after.ctimeMs !== ctimeMs))
      )
        throw new Error("Codex rollout changed during the read");
    }
    const result = skipping
      ? { ...state, unreadable: state.unreadable + 1 }
      : restBytes > 0
        ? readOn(
            state,
            decode(concat(restChunks, restBytes), restOffset),
            pubkey,
          )
        : state;
    if (fileId && paged.get(key) === entry)
      entry.stop = { fileId, size, mtimeMs, ctimeMs, result };
    return result;
  } finally {
    if (!entry.stop && paged.get(key) === entry) paged.delete(key);
  }
}

/** Reads `agent`'s rollouts on `host`: each on from where
 * its last read stopped while it has only grown, whole when small, or in pages
 * when larger than the whole-file limit; undefined for one that is gone. Of
 * the agent's rollouts, only those of `threads` keep where they stopped. */
function rolloutReader(
  host: UsageHost,
  agent: Agent,
  threads: readonly Thread[],
  signal: AbortSignal,
) {
  const { stops, paged, stopOf } = stopsOf(host.spawn, agent, threads);
  const readFrom = (state: Rollout, text: string) =>
    readOn(state, text, agent.pubkey);
  const read = async (path: string) => {
    const key = stopOf(path);
    const existing = paged.get(key);
    if (existing?.stop && host.readFilePage && host.stat) {
      let info: HostFileStat;
      try {
        info = await host.stat(path);
      } catch (error) {
        if (paged.get(key) === existing) paged.delete(key);
        throw error;
      }
      signal.throwIfAborted();
      if (info.size > READ_LIMIT)
        return readPages(
          host.stat.bind(host),
          host.readFilePage.bind(host),
          paged,
          key,
          path,
          agent.pubkey,
          signal,
          info,
        );
      if (paged.get(key) === existing) paged.delete(key);
    }
    try {
      return await readGrowing(stops, key, {
        ...(host.readFilePage && {
          readPage: host.readFilePage.bind(host, path),
        }),
        readWhole: async () => {
          const file = await host.readFile(path);
          signal.throwIfAborted();
          return file;
        },
        limit: READ_LIMIT,
        unread: () => UNREAD,
        readOn: readFrom,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (
        !host.readFilePage ||
        !host.stat ||
        !/larger than 50 MB/.test(error instanceof Error ? error.message : "")
      )
        throw error;
      return readPages(
        host.stat.bind(host),
        host.readFilePage.bind(host),
        paged,
        key,
        path,
        agent.pubkey,
        signal,
      );
    }
  };
  return async ({ path }: Thread) => {
    if (!path?.endsWith(".jsonl")) return undefined;
    try {
      return await reader(() => {
        signal.throwIfAborted();
        return read(path);
      });
    } catch (error) {
      signal.throwIfAborted();
      if (/no such file/i.test(error instanceof Error ? error.message : ""))
        return undefined;
      throw error;
    }
  };
}

/** The agent's Codex threads in use since `since`, found by the agent's name
 * in their thread names and kept when their rollout names its pubkey and
 * was started for this membership. */
export async function readUsage(
  host: UsageHost,
  agent: Readonly<{ key: string; pubkey: string; name: string }>,
  since: number,
  signal: AbortSignal,
  waiting = false,
): Promise<SessionUsage[]> {
  const { spawn } = host;
  // `spawn` itself keys what is kept between reads, so only the start differs.
  const withRoom: Spawn = (id, options) =>
    spawn(id, { ...options, makeRoom: { signal } });
  const listed = async (rpc: AppServer) => {
    const named = await list(rpc, { searchTerm: `· ${agent.name}` }, since);
    return Promise.all(
      named
        .filter((thread) => thread.updatedAt * 1000 >= since)
        .map(async (thread) => ({
          thread,
          subagents: await spawned(rpc, thread.id),
        })),
    );
  };
  const queue = await withServer(spawn, signal, listed).catch((error) => {
    if (!waiting || error !== PROCESS_LIMIT) throw error;
    return roomTurn(() => withServer(withRoom, signal, listed));
  });
  const rollout = rolloutReader(
    host,
    agent,
    queue.flatMap(({ thread, subagents }) => [thread, ...subagents]),
    signal,
  );
  const agents = cache.get(spawn) ?? new Map<string, Map<string, Read>>();
  cache.set(spawn, agents);
  const prefix = `${agent.key}/`;
  const earlier =
    agents.get(agent.key) ??
    new Map(
      [
        ...((await host.usage?.load<Read["session"]>(HARNESS, prefix)) ?? []),
      ].map(([key, { stamp, value }]) => [
        key.slice(prefix.length),
        { stamp, session: value, cached: true as const },
      ]),
    );
  const missingPrompt = (session: SessionUsage | undefined) =>
    session?.observations.some(
      ({ tokens }) =>
        tokens.input === undefined &&
        tokens.prompt === undefined &&
        (tokens.cacheRead === undefined || tokens.cacheWrite === undefined),
    ) ?? false;
  const reads = new Map<string, Read>();
  const startedAt = Date.now();
  const found: SessionUsage[] = [];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      signal.throwIfAborted();
      const threads = [next.thread, ...next.subagents];
      const stamp = JSON.stringify(
        threads.map(({ id, path, updatedAt }) => [id, path, updatedAt]),
      );
      let read = earlier.get(next.thread.id);
      const staleCached =
        read?.stamp === stamp && !!read.cached && missingPrompt(read.session);
      let refreshed = false;
      if (read?.stamp !== stamp || staleCached) {
        const file = await rollout(next.thread);
        if (file === undefined) {
          if (!staleCached || !read) continue;
          read = { stamp: read.stamp, session: read.session };
        } else {
          const subagents = await Promise.all(next.subagents.map(rollout));
          const session = await revised(
            file,
            agent.key,
            [next.thread.id, ...subagents],
            async () => {
              const usage = threadUsage(next.thread.id, file, subagents, agent);
              return usage && withRevision(usage);
            },
          );
          if (
            staleCached &&
            read?.session &&
            (!session?.observations.length || session.gaps.length)
          ) {
            read = {
              stamp: read.stamp,
              session: session?.gaps.length
                ? { ...read.session, gaps: session.gaps }
                : read.session,
            };
          } else {
            const unchanged =
              staleCached && session?.revision === read?.session?.revision;
            read = { stamp, session };
            refreshed = !unchanged;
          }
        }
      }
      signal.throwIfAborted();
      // A thread updated within the last moments is read again next time.
      if (
        threads.every(
          ({ updatedAt }) => updatedAt * 1000 < startedAt - SETTLE_MS,
        )
      ) {
        if (refreshed)
          host.usage?.save(
            HARNESS,
            prefix + next.thread.id,
            stamp,
            read.session,
          );
        reads.set(next.thread.id, read);
      }
      if (read.session && read.session.lastAt >= since)
        found.push(read.session);
    }
  };
  await Promise.all(Array.from({ length: READERS }, worker));
  // Threads outside this read's range stay for a wider one.
  signal.throwIfAborted();
  agents.set(agent.key, new Map([...earlier, ...reads]));
  return found.sort((a, b) => b.lastAt - a.lastAt);
}
