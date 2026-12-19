// Agent storage: each agent's settings, the owner's teams, unfinished setups,
// and the sessions agent types save. In the desktop app it lives in the
// `agents/state` folder beside the agent identities, one file per key, so the
// standalone agent host (`buzz-agent-host`) reads and writes the same state.
// Elsewhere, as in a browser, it is this page's localStorage.
//
// Storage reads are synchronous, so the app reads every file once before it
// starts, but those under `UNCOPIED_PREFIXES`, and then keeps a copy in
// memory. Each write changes the copy at once and is then saved, in order, to
// its key's file. Another program's later writes reach this copy only when
// the app starts again. `read` reads saved state without changing this copy.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { CONFIG_STORAGE_KEY } from "./agent-config";
import { CATCH_UP_KEY, CATCH_UP_PREFIX } from "./catch-up";
import { INTERRUPTED_PREFIX } from "./interrupted";
import { AUTO_RESUME_KEY, AUTO_RESUMED_PREFIX } from "./auto-resume";
import { CONVERSATION_SECTIONS_PREFIX } from "./conversation-sections";
import { PROMPT_SECTIONS_KEY } from "./prompt-sections";
import { PROMPTS_PREFIX } from "./session-prompts";
import { SYNCED_TEAMS_KEY } from "./team-config";
import { TEAM_MOVES_KEY } from "./team-migration";
import {
  localStore,
  type AgentScanOptions,
  type AgentStateEntry,
  type AgentStore,
  ARCHIVE_UNCHECKED_KEY,
  RECORD_PREFIX,
  SHARED_CHANNELS_PREFIX,
  STORAGE_KEY,
  type SaveOnto,
  StaleWrite,
  UnsavedWrite,
  TEAMS_KEY,
  UNFINISHED_KEY,
  WAKES_PREFIX,
} from "./store";

export { localStore, type AgentStore } from "./store";

/** The localStorage keys of agent state, moved into agent storage once. */
export function isAgentKey(key: string) {
  return (
    key === STORAGE_KEY ||
    key === TEAMS_KEY ||
    key === UNFINISHED_KEY ||
    key === ARCHIVE_UNCHECKED_KEY ||
    key === CATCH_UP_KEY ||
    key.startsWith(CATCH_UP_PREFIX) ||
    key.startsWith(INTERRUPTED_PREFIX) ||
    // Whether those resume without asking, and which did.
    key === AUTO_RESUME_KEY ||
    key.startsWith(AUTO_RESUMED_PREFIX) ||
    key.startsWith(RECORD_PREFIX) ||
    key.startsWith(SHARED_CHANNELS_PREFIX) ||
    key.startsWith(WAKES_PREFIX) ||
    key.startsWith("buzz.agent.execution.v1:") ||
    key.startsWith("buzz.agents.session-admission.v1:") ||
    // The standing instructions plugins gave agents' conversations.
    key.startsWith("buzz.agents.conversation-instructions.v1:") ||
    // The owner's choices for the base prompt's sections.
    key === PROMPT_SECTIONS_KEY ||
    // The sections plugins replaced in the conversations they manage.
    key.startsWith(CONVERSATION_SECTIONS_PREFIX) ||
    // The sessions the bundled agent types save.
    key.startsWith("buzz.claude-code.sessions.") ||
    key.startsWith("buzz.codex.sessions.") ||
    // What each session started with, for its activity.
    key.startsWith(PROMPTS_PREFIX) ||
    // The relay-synced copies of agent settings that starts use.
    key === CONFIG_STORAGE_KEY ||
    // The synced team rosters that starts use.
    key === SYNCED_TEAMS_KEY ||
    // Local teams' moves to their community, under way.
    key === TEAM_MOVES_KEY ||
    // The device-wide defaults that blank agent settings inherit.
    key === "buzz.claude-code.provider-defaults.v1" ||
    key === "buzz.codex.provider-defaults.v1" ||
    // TEMPORARY agents rename: see migrate-storage.ts.
    key.startsWith("buzz.agents2.")
  );
}

let loaded: AgentStore | undefined;
let recovered: boolean | undefined;

/** Set only for the native main document, before its agent service starts. */
export const agentPageRecovered = () => recovered;

/** Agent storage, once `loadAgentStorage` has read it; localStorage before
 * that, and outside the desktop app. */
export function agentStorage(): AgentStore {
  return loaded ?? localStore();
}

/** After recovery, existing native values win over this window's writes. */
export const usingAgentStorageFallback = () => isTauri() && !loaded;

/** A window without native storage cannot know which agents are bound. */
export function executionStorage(fallback: AgentStore): AgentStore {
  if (!isTauri()) return fallback;
  if (loaded) return loaded;
  return Object.freeze({
    ...fallback,
    read: async () => {
      throw new Error(
        "Native agent storage is unavailable. Restart Buzz before running agents.",
      );
    },
    add: async () => {
      throw new Error(
        "Native agent storage is unavailable. Restart Buzz before running agents.",
      );
    },
  });
}

/** What saving a key only over the value expected did. */
export type SetIf =
  | { status: "saved" }
  | {
      status: "changed";
      current: string | null;
      /** The file that holds `current`, when the native side tells. */
      version?: string | null;
    }
  | { status: "unsaved"; error: string };

/** Session admission's records of single requests: one per admitted turn,
 * with no end. session-admission.ts reads them only through `read` and saves
 * them only through `add`, which both reach the files, so the start copy
 * leaves them out. */
export const UNCOPIED_PREFIXES = [
  'buzz.agents.session-admission.v1:["invocation",',
  'buzz.agents.session-admission.v1:["route",',
] as const;

const isUncopied = (key: string) =>
  UNCOPIED_PREFIXES.some((prefix) => key.startsWith(prefix));

type Native = Readonly<{
  /** `key` alone, or else every key but those that start with one of
   * `skip`. */
  load(key?: string, skip?: readonly string[]): Promise<Record<string, string>>;
  /** The saved keys that start with `prefix`, read without the others. */
  scan?: AgentStore["scan"];
  entry?(key: string): Promise<AgentStateEntry | null>;
  set(key: string, value: string | null): Promise<void>;
  /** Saves `value` only if no file holds `key`, in one step; resolves with
   * what the file held when one did, else null. */
  add?(key: string, value: string): Promise<string | null>;
  /** Saves `value` under an agent record's `key` only while it holds
   * `expected` (null: nothing), in one step another program can't come
   * between, and with a `version`, only while it is still that file, even
   * replaced with the same text; an empty `version`, for a file not known,
   * saves nothing while one holds the key, and tells which. Rejects only when
   * the save failed after the file was replaced. */
  setIf?(
    key: string,
    value: string,
    expected: string | null,
    version?: string | null,
  ): Promise<SetIf>;
}>;

const native: Native = {
  load: (key, skip) => invoke("app_agent_state_load", { key, skip }),
  scan: (prefix, options) =>
    invoke("app_agent_state_load", { prefix, cache: options?.cache }),
  entry: (key) => invoke("app_agent_state_entry", { key }),
  set: async (key, value) => {
    await invoke("app_agent_state_set", { key, value });
  },
  add: (key, value) =>
    invoke("app_agent_state_set", { key, value, absent: true }),
  setIf: (key, value, expected, version) =>
    invoke("app_agent_state_set_if", { key, value, expected, version }),
};

/** Agent storage holds this key once every agent key in localStorage was
 * moved into it. */
export const MOVED_KEY = "buzz.agents.state-moved.v1";

/** Reads agent storage before the app starts. It moves agent state the app
 * kept in localStorage into it. Before the first move finishes, agent keys in
 * localStorage are the newer copy and replace what agent storage has, but for
 * the request records `UNCOPIED_PREFIXES` names, whose saved value wins. After
 * it, agent storage is the full copy: agent keys in localStorage come from a
 * start that could not use agent storage and began with none, so they fill
 * in only keys agent storage does not have. Agent keys leave localStorage
 * only once every one is saved; if agent storage cannot be read, a copy
 * fails, or this takes longer than `timeoutMs`, the app uses localStorage
 * until the next start. */
export async function loadAgentStorage(
  local: Storage = globalThis.localStorage,
  files: Native | undefined = isTauri() ? native : undefined,
  timeoutMs = 60_000,
): Promise<AgentStore> {
  loaded = undefined;
  recovered = undefined;
  if (!files) return localStore(local);
  let late = false;
  const move = async () => {
    const [items, recovery] = await Promise.all([
      files.load(undefined, UNCOPIED_PREFIXES),
      files === native
        ? invoke<boolean | null>("app_agent_take_page_recovery").catch(
            (error: unknown) => {
              console.warn("Agent page recovery could not be read", error);
              return null;
            },
          )
        : null,
    ]);
    const storage = fileStore(
      new Map(Object.entries(items)),
      files.set,
      files.add,
      async (key) => (await files.load(key))[key] ?? null,
      files.scan ??
        (async (prefix) =>
          Object.fromEntries(
            Object.entries(await files.load()).filter(([key]) =>
              key.startsWith(prefix),
            ),
          )),
      files.setIf,
      files.entry,
    );
    const moved: string[] = [];
    for (let index = 0; index < local.length; index++) {
      const key = local.key(index);
      if (key && isAgentKey(key)) moved.push(key);
    }
    const finished = storage.get(MOVED_KEY) !== null;
    const copies: Promise<void>[] = [];
    for (const key of moved) {
      const value = local.getItem(key);
      if (value === null || storage.get(key) === value) continue;
      // A saved request record always wins: session admission only adds
      // them, and the copy does not hold them.
      if (!finished && !isUncopied(key)) {
        copies.push(storage.set(key, value));
        continue;
      }
      // `add`, as the copy does not hold every saved key.
      copies.push(
        storage.add(key, value).then((kept) => {
          if (kept !== value)
            console.warn(
              `Agent state ${key} from a start without agent storage was not kept`,
            );
        }),
      );
    }
    await Promise.all(copies);
    if (!finished) await storage.set(MOVED_KEY, "1");
    // Too late: the app already started with localStorage, which keeps them.
    // So this start's keys are again the newer copy.
    if (late) {
      if (!finished)
        void storage.set(MOVED_KEY, null).catch(() => {
          // Logged by the store; the next start copies the keys again.
        });
      throw new Error("Agent storage took too long");
    }
    for (const key of moved) local.removeItem(key);
    loaded = storage;
    recovered = recovery ?? undefined;
    return storage;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(new Error("Agent storage took too long"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([move(), timeout]);
  } catch (error) {
    console.error(
      "Agent storage could not be used; using this window's",
      error,
    );
    return localStore(local);
  } finally {
    clearTimeout(timer);
  }
}

/** How many times a save onto what a key holds is made again while other
 * programs keep saving it. */
const SAVE_ONTO_TRIES = 6;

/** Agent storage holds a copy in memory and saves updates in order.
 * Atomic inserts wait only for writes to the same key. A failed write puts
 * back the saved value, so callers can retry it. */
export function fileStore(
  items: Map<string, string>,
  save: Native["set"],
  add: NonNullable<Native["add"]> = async (key, value) => {
    await save(key, value);
    return null;
  },
  read?: (key: string) => Promise<string | null>,
  scan?: AgentStore["scan"],
  setIf?: Native["setIf"],
  entry?: AgentStore["readEntry"],
): AgentStore {
  /** What each key's file holds, as far as this program saved it. */
  const durable = new Map(items);
  /** Each key's last write, until it is saved. */
  const pending = new Map<string, Promise<unknown>>();
  /** Counts every change to `items`. */
  let revision = 0;
  let queue: Promise<unknown> = Promise.resolve();
  /** Saves `value` onto what `key` holds, in one step with reading it: onto
   * what the file holds, or what this program last saved when it can't be
   * read, and again onto what it holds instead each time another program
   * saved it since. Where the files tell which file holds it, `until` is
   * told too, and the save goes ahead only onto that file. */
  const saveOnto = async (
    key: string,
    value: string,
    until: SaveOnto,
    setIf: NonNullable<Native["setIf"]>,
  ) => {
    let known = true;
    let version: string | null | undefined;
    let expected = await (entry
      ? entry(key).then((held) => {
          version = held?.version ?? null;
          return held?.value ?? null;
        })
      : (read ?? (async () => durable.get(key) ?? null))(key)
    ).catch(() => {
      known = false;
      // Which file holds it isn't known: the files say, before saving.
      version = entry ? "" : undefined;
      return durable.get(key) ?? null;
    });
    for (let tries = 0; tries < SAVE_ONTO_TRIES; tries++) {
      const saved = until(expected, value, version);
      // Onto a copy that may be out of date, it may only seem to no longer
      // apply.
      if (saved === false)
        throw known
          ? new StaleWrite()
          : new UnsavedWrite(
              `Agent state ${key} could not be read before saving`,
            );
      if (saved === null) {
        await save(key, null);
        return null;
      }
      const done = await setIf(key, saved, expected, version);
      if (done.status === "saved") return saved;
      if (done.status === "unsaved")
        throw new UnsavedWrite(`Agent state ${key} was not saved`, {
          cause: done.error,
        });
      expected = done.current;
      version = done.version;
      known = true;
    }
    throw new UnsavedWrite(`Agent state ${key} kept changing while saving`);
  };
  const write = (
    key: string,
    value: string | null,
    absent = false,
    until?: SaveOnto,
  ) => {
    const same = pending.get(key)?.catch(() => {});
    const before = absent
      ? (same ?? Promise.resolve())
      : Promise.all([queue, same]);
    const next = before.then(async () => {
      if (
        until &&
        setIf &&
        value !== null &&
        !absent &&
        key.startsWith(RECORD_PREFIX)
      )
        return saveOnto(key, value, until, setIf);
      // Onto what is saved now, not what this program last saved: another
      // program may have written it since.
      const saved = until
        ? until(
            read
              ? await read(key).catch((error: unknown) => {
                  throw new UnsavedWrite(
                    `Agent state ${key} could not be read before saving`,
                    { cause: error },
                  );
                })
              : (durable.get(key) ?? null),
            value,
          )
        : value;
      if (saved === false) throw new StaleWrite();
      if (absent && saved !== null) return (await add(key, saved)) ?? saved;
      await save(key, saved);
      return saved;
    });
    pending.set(key, next);
    const done = next.then(
      (kept) => {
        if (kept === null) durable.delete(key);
        else durable.set(key, kept);
        if (pending.get(key) !== next) return kept;
        pending.delete(key);
        if (kept !== null && items.get(key) !== kept) {
          items.set(key, kept);
          revision++;
        }
        return kept;
      },
      (error: unknown) => {
        if (!(error instanceof StaleWrite))
          console.error(`Agent state ${key} was not saved`, error);
        if (pending.get(key) === next) {
          pending.delete(key);
          const kept = durable.get(key);
          if (kept === undefined) items.delete(key);
          else items.set(key, kept);
          revision++;
        }
        throw error;
      },
    );
    if (!absent) queue = done.catch(() => {});
    return done;
  };
  return Object.freeze({
    ...(read && { durableTimerHandoff: true as const }),
    keys: () => [...items.keys()],
    get: (key: string) => items.get(key) ?? null,
    read: async (key: string) => {
      // A dropped write saved nothing, so what is saved is read as it is.
      await pending.get(key)?.catch((error: unknown) => {
        if (!(error instanceof StaleWrite)) throw error;
      });
      return read ? read(key) : (durable.get(key) ?? null);
    },
    ...(entry && {
      readEntry: async (key: string) => {
        await pending.get(key);
        return entry(key);
      },
    }),
    scan: async (prefix: string, options?: AgentScanOptions) => {
      await Promise.all(
        [...pending]
          .filter(([key]) => key.startsWith(prefix))
          .map(([, saved]) => saved),
      );
      return scan
        ? scan(prefix, options)
        : Object.fromEntries(
            [...durable].filter(([key]) => key.startsWith(prefix)),
          );
    },
    set: async (key: string, value: string | null, until?: SaveOnto) => {
      if (value === null) items.delete(key);
      else items.set(key, value);
      revision++;
      await write(key, value, false, until);
    },
    add: async (key: string, value: string) => {
      const held = items.get(key);
      if (held !== undefined) {
        await pending.get(key);
        return durable.get(key) ?? held;
      }
      items.set(key, value);
      revision++;
      return (await write(key, value, true)) ?? value;
    },
    revision: () => revision,
  });
}
