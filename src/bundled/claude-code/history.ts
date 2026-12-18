// The session files in an agent's Claude Code project directory, and where in
// Buzz each was started. Claude Code owns the files; nothing here writes them.
// What each file said is kept by its modification time, while the app runs
// and, for usage reads, in the usage cache across restarts: a later look
// lists the directory again and searches only the files changed since.
import { limited, type UsageCache } from "../../features/agents/session-usage";
import type { ClaudeNative } from "./native";
import type { Digest } from "./usage";

/** Files one search names, under the app's 256 process arguments. */
const SEARCH_FILES = 200;
/** Searches run at once, across every project. */
const SEARCHES = 8;
const HARNESS = "claude-code";

const searching = limited(SEARCHES);

/** Where in Buzz a session was started, from its first prompt's context. */
export type Start = Readonly<{
  channelId: string;
  /** Absent from prompts written before agents were named. */
  agent?: string;
  scope?: string;
  root?: string;
}>;

/** One Claude Code project directory as the app's earlier reads left it. */
export type Project = {
  /** The listing under way, which reads made meanwhile share, the time it
   * searches from, and the usage caches of those reads, which what it searches
   * is saved to. */
  listing?:
    | { done: Promise<void>; since: number; caches: Set<UsageCache> }
    | undefined;
  /** Each file's modification time when its start or digest was found. A
   * file the directory no longer has stays while its digest is kept. */
  files: Map<string, number>;
  /** The files the latest listing found. */
  listed?: ReadonlySet<string>;
  /** Each session's subagent transcripts, by path. */
  subagents: ReadonlyMap<string, readonly string[]>;
  /** Where each session file's first prompt says it was started. */
  starts: Map<string, Start>;
  /** Session files searched that Buzz did not start, searched again once
   * changed. */
  unstarted: Set<string>;
  /** Why the latest listing could not search some session files, which are
   * in neither `starts` nor `unstarted` and are searched again next time. */
  incomplete?: Error | undefined;
  /** Each file's usage digest by path, undefined when it is gone; dropped
   * here when a listing finds the file changed. */
  digests: Map<string, Promise<Digest | undefined>>;
  /** The digests read, which outlive their files: Claude Code deletes old
   * transcripts, not the usage they record. */
  kept: Map<string, Digest>;
  /** The usage caches already restored from. */
  restored: WeakMap<UsageCache, Promise<void>>;
};
/** What the usage cache keeps of a file: where it was started (null when
 * Buzz did not start it, absent before it is searched) and its digest. */
type Saved = Readonly<{ start?: Start | null; digest?: Digest }>;
/** Per host, so a plugin that reloads starts over. */
const cache = new WeakMap<ClaudeNative, Map<string, Project>>();

const projectDir = (project: string) => `~/.claude/projects/${project}`;

/** Saves what is known of the file at `path` to `caches`. */
function save(
  state: Project,
  project: string,
  path: string,
  caches: Iterable<UsageCache>,
) {
  const stamp = state.files.get(path);
  if (stamp === undefined) return;
  const start = state.starts.get(path);
  const digest = state.kept.get(path);
  const saved: Saved = {
    ...(start ? { start } : state.unstarted.has(path) ? { start: null } : {}),
    ...(digest ? { digest } : {}),
  };
  for (const usage of caches)
    usage.save(HARNESS, `${project}/${path}`, String(stamp), saved);
}

/** Keeps the digest `pending` gives the file at `path`, unless the file
 * changed while it was read. */
export function keep(
  state: Project,
  project: string,
  path: string,
  pending: Promise<Digest | undefined>,
  usage?: UsageCache,
) {
  void pending.then(
    (digest) => {
      if (!digest || state.digests.get(path) !== pending) return;
      state.kept.set(path, digest);
      if (usage) save(state, project, path, [usage]);
    },
    () => {},
  );
}

/** Fills in, between listings, what `usage` kept that `state` does not
 * know; what it knows of a file at another time stays. */
async function restore(state: Project, project: string, usage: UsageCache) {
  const saved = await usage.load<Saved>(HARNESS, `${project}/`);
  while (state.listing) await state.listing.done.catch(() => {});
  for (const [key, { stamp, value }] of saved) {
    const path = key.slice(project.length + 1);
    const at = Number(stamp);
    if ((state.files.get(path) ?? at) !== at) continue;
    state.files.set(path, at);
    if (!state.starts.has(path) && !state.unstarted.has(path)) {
      if (value.start) state.starts.set(path, value.start);
      else if (value.start === null) state.unstarted.add(path);
    }
    if (value.digest && !state.digests.has(path)) {
      state.kept.set(path, value.digest);
      state.digests.set(path, Promise.resolve(value.digest));
    }
  }
}

const FIELD =
  /^([^/]+\.jsonl):(Session scope|Channel|Thread root|Agent): (.*)$/;
/** The start or end of a prompt's thread context, which comes before its own. */
const CONTEXT_TAG = /^([^/]+\.jsonl):<(\/?)(?:thread|conversation)-context>$/;

/** Records where each of the session files at `paths` was started, one
 * search for every file: the search stops at a file's first prompt. Returns
 * why the search failed for some files, which it leaves unrecorded. */
async function search(
  native: ClaudeNative,
  project: string,
  state: Project,
  paths: readonly string[],
) {
  const { found: matches, failed } = await native.starts(
    projectDir(project),
    paths,
  );
  const found = [...matches].flatMap(([name, fields]) =>
    fields.map((field) => `${name}:${field}`),
  );
  const unread = new Set(failed.keys());
  const fields = new Map<string, Map<string, string>>();
  const quoting = new Set<string>();
  for (const line of found) {
    const [, tagged, end] = CONTEXT_TAG.exec(line) ?? [];
    if (tagged) {
      // The prompt opens with its thread context, so only a start before any
      // other match is its own; its end clears the quoted messages' fields.
      // Later tags are the Canvas's or a message's text.
      if (!end && !fields.has(tagged)) {
        fields.set(tagged, new Map());
        quoting.add(tagged);
      } else if (end && quoting.delete(tagged)) fields.get(tagged)?.clear();
      continue;
    }
    const [, name, field, value] = FIELD.exec(line) ?? [];
    if (!name || !field || value === undefined) continue;
    const named = fields.get(name) ?? new Map<string, string>();
    fields.set(name, named);
    // The first is the opening context's; a later one on its line is quoted.
    if (!named.has(field)) named.set(field, value.trim());
  }
  for (const name of paths) {
    const named = fields.get(name);
    const channel = named?.get("Channel");
    if (!named || (!channel && named.get("Session scope") !== "community")) {
      state.starts.delete(name);
      if (unread.has(name)) state.unstarted.delete(name);
      else state.unstarted.add(name);
      continue;
    }
    const agent = named.get("Agent");
    const scope = named.get("Session scope");
    const root = named.get("Thread root");
    state.starts.set(name, {
      channelId:
        channel?.match(/\(#([^)]+)\)$/)?.[1] ?? channel ?? "@community",
      ...(agent ? { agent } : {}),
      ...(scope ? { scope } : {}),
      ...(root ? { root } : {}),
    });
    state.unstarted.delete(name);
  }
  return failed.size
    ? new Error(
        `Couldn’t read the Claude Code history: ${[...failed.values()].join("; ")}`,
      )
    : undefined;
}

/** Brings `state` up to date with the project's files: what is known of
 * files changed or gone since is dropped, but for kept digests, and the session
 * files changed or new since `since` are searched for where they were
 * started. Older ones are left unsearched, for a read from earlier. */
async function refresh(
  native: ClaudeNative,
  project: string,
  state: Project,
  since: number,
  caches: Iterable<UsageCache>,
) {
  const listed = await native.list(projectDir(project));
  for (const [path, at] of state.files) {
    if (listed.get(path) === at && (state.listed?.has(path) ?? true)) continue;
    if (!listed.has(path) && state.kept.has(path)) continue;
    state.files.delete(path);
    state.starts.delete(path);
    state.unstarted.delete(path);
    state.digests.delete(path);
    state.kept.delete(path);
  }
  for (const [path, at] of listed) state.files.set(path, at);
  state.listed = new Set(listed.keys());
  const subagents = new Map<string, string[]>();
  for (const path of state.files.keys()) {
    const match = /^([\w-]+)\/subagents\/[^/]+\.jsonl$/.exec(path);
    if (match?.[1])
      subagents.set(match[1], [...(subagents.get(match[1]) ?? []), path]);
  }
  // A session written to since, or one of its subagents.
  const recent = (name: string, at: number) =>
    at >= since ||
    (subagents.get(name.slice(0, -".jsonl".length)) ?? []).some(
      (path) => (listed.get(path) ?? -Infinity) >= since,
    );
  const unsearched = [...listed].flatMap(([name, at]) =>
    /^[^/]+\.jsonl$/.test(name) &&
    recent(name, at) &&
    !state.starts.has(name) &&
    !state.unstarted.has(name)
      ? [name]
      : [],
  );
  // In parallel: one search takes a core, and the first reads every file.
  const size = Math.max(
    1,
    Math.min(SEARCH_FILES, Math.ceil(unsearched.length / SEARCHES)),
  );
  const batches = Array.from(
    { length: Math.ceil(unsearched.length / size) },
    (_, index) => unsearched.slice(index * size, (index + 1) * size),
  );
  const failures = await Promise.all(
    batches.map((batch) =>
      searching(() => search(native, project, state, batch)),
    ),
  );
  for (const name of unsearched) save(state, project, name, caches);
  state.incomplete = failures.find(Boolean);
  state.subagents = subagents;
}

/** The project directory's files as listed now, its session files changed
 * since `since` searched. Reads made together share one listing; files changed
 * while it ran are listed next time. A session file it could not search leaves
 * `incomplete` set; each reader decides whether what it did find will do. A
 * `usage` cache is restored from once, and what the listings it shares
 * search is saved to it. */
export async function readProject(
  native: ClaudeNative,
  project: string,
  { since = -Infinity, usage }: { since?: number; usage?: UsageCache } = {},
) {
  const projects = cache.get(native) ?? new Map<string, Project>();
  cache.set(native, projects);
  let state = projects.get(project);
  if (!state) {
    state = {
      files: new Map(),
      subagents: new Map(),
      starts: new Map(),
      unstarted: new Set(),
      digests: new Map(),
      kept: new Map(),
      restored: new WeakMap(),
    };
    projects.set(project, state);
  }
  const current = state;
  if (usage) {
    // Every read with this cache waits for its one restore.
    const restoring =
      current.restored.get(usage) ?? restore(current, project, usage);
    current.restored.set(usage, restoring);
    await restoring;
  }
  // A listing under way that searched from later is followed by one from
  // `since`.
  let joined: NonNullable<Project["listing"]>;
  do {
    if (!current.listing) {
      const caches = new Set<UsageCache>();
      const listing: NonNullable<Project["listing"]> = {
        since,
        caches,
        done: refresh(native, project, current, since, caches).finally(() => {
          if (current.listing === listing) current.listing = undefined;
        }),
      };
      current.listing = listing;
    }
    joined = current.listing;
    if (usage) joined.caches.add(usage);
    await joined.done;
  } while (joined.since > since);
  return current;
}
