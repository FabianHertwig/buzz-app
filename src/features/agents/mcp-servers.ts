// An agent's own MCP servers: a list kept in the agent's settings and synced
// with them. Any member of its config channel, the agent too, can publish its
// settings (NIP-AP), so a device starts only a list from a revision the owner
// published. Values of env vars and headers never sync:
// they stay in this device's credential store (`agent_env.rs`), under names
// `envName` gives, and only their names are in the list. Each server's values
// sit under its `slot`, which a save that changes the server replaces, so a
// published list never finds values meant for another definition.
import { invoke, isTauri } from "@tauri-apps/api/core";

export type McpServer = Readonly<
  { name: string; enabled: boolean; slot: string } & (
    | { transport: "stdio"; command: string; args: string[]; env: string[] }
    | { transport: "http"; url: string; headers: string[] }
  )
>;
export type McpTransport = McpServer["transport"];

export type McpList = Readonly<{
  servers: readonly McpServer[];
  /** Names of servers from the harness's own config the owner turned on;
   * the rest stay off. */
  enabledInherited: readonly string[];
}>;

/** A server from the harness's own config, where it says it came from. */
export type McpInherited = Readonly<{ name: string; source: string }>;

export const EMPTY_LIST: McpList = { servers: [], enabledInherited: [] };

/** A server name: what a harness can take as a key and a tool prefix. */
export const NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** An env var or header name. */
export const KEY = /^[A-Za-z0-9_.-]{1,48}$/;
/** Where a server's values are kept: 16 lowercase hex digits. */
const SLOT = /^[0-9a-f]{16}$/;

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");
const isKeys = (v: unknown): v is string[] =>
  isStrings(v) && v.every((k) => KEY.test(k)) && new Set(v).size === v.length;

/** Whether `url` is an http(s) URL. */
export function isHttpUrl(url: string) {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Whether `v` is a server a list can hold: the one check the form and the
 * parser share, so the owner can't save what a launch refuses. */
export function isServer(v: unknown): v is McpServer {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  if (typeof s.name !== "string" || !NAME.test(s.name)) return false;
  if (typeof s.enabled !== "boolean") return false;
  if (typeof s.slot !== "string" || !SLOT.test(s.slot)) return false;
  return s.transport === "stdio"
    ? typeof s.command === "string" &&
        s.command.trim() !== "" &&
        isStrings(s.args) &&
        isKeys(s.env)
    : s.transport === "http" &&
        typeof s.url === "string" &&
        isHttpUrl(s.url) &&
        isKeys(s.headers);
}

/** The list `value` holds, or undefined when it isn't one. */
export function listOf(value: unknown): McpList | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { servers, enabledInherited } = value as Record<string, unknown>;
  if (!Array.isArray(servers) || !servers.every(isServer)) return undefined;
  if (!isStrings(enabledInherited)) return undefined;
  if (new Set(servers.map((s) => s.name)).size !== servers.length)
    return undefined;
  if (new Set(servers.map((s) => s.slot)).size !== servers.length)
    return undefined;
  return { servers, enabledInherited };
}

/** Why an agent's settings carry servers it won't start: someone other than
 * its owner published them, so they could run anything on its devices. */
export const NOT_OWNERS =
  "Someone other than this agent's owner last changed its settings, so its MCP servers are paused. Reset them, or go back to the owner's revision in History.";

export type McpStatus =
  | Readonly<{ ok: true; list: McpList }>
  | Readonly<{ ok: false; reason: string }>;

/** The agent's list as its resolved config has it: `mcpServers` only from a
 * revision its owner published, `mcpPaused` when another's carried some. */
export function mcpStatus(config: unknown): McpStatus {
  const c = config as { mcpServers?: unknown; mcpPaused?: unknown } | undefined;
  if (typeof c?.mcpPaused === "string")
    return { ok: false, reason: c.mcpPaused };
  if (c?.mcpServers === undefined) return { ok: true, list: EMPTY_LIST };
  const list = listOf(c.mcpServers);
  return list
    ? { ok: true, list }
    : { ok: false, reason: "These MCP servers can't be read" };
}

/** Whether the agent's list is paused: its sessions then start none of the
 * harness's own servers either, so a list the owner didn't publish can't
 * turn back on one they switched off. */
export const mcpPaused = (config: unknown) => !mcpStatus(config).ok;

/** What a session started with, so only a change to the list restarts it:
 * the list a launch would use, "paused" for one that starts none of the
 * harness's own, or null when it would use none. */
export function mcpFingerprint(config: unknown): string | null {
  const check = mcpStatus(config);
  if (!check.ok) return "paused";
  return check.list.servers.length || check.list.enabledInherited.length
    ? JSON.stringify(check.list)
    : null;
}

const hex = (text: string) =>
  [...new TextEncoder().encode(text)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();

/** The prefix of every value kept under `slot`. */
export const slotPrefix = (slot: string) => `BUZZMCP_${slot.toUpperCase()}_`;

/** The variable a server's env var or header value is kept and passed under:
 * Buzz's prefix, the server's slot and the name in hex, so no two servers'
 * or names' values meet, even where names ignore case. Not a `BUZZ_` name,
 * which Buzz strips from agent processes. */
export const envName = (slot: string, name: string) =>
  `${slotPrefix(slot)}${hex(name)}`;

/** A new slot, none of `taken`. */
export function newSlot(taken: Iterable<string> = []): string {
  const used = new Set(taken);
  for (;;) {
    const slot = [...crypto.getRandomValues(new Uint8Array(8))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (!used.has(slot)) return slot;
  }
}

/** The values of the agent's servers, by `envName`; empty without native.
 * Only harnesses that must send values in their protocol read them. */
export async function mcpValues(
  agent: string,
): Promise<Readonly<Record<string, string>>> {
  if (!isTauri()) return {};
  return invoke<Record<string, string>>("agent_mcp_env_values", { agent });
}

/** The value names saved for the agent here. */
export async function mcpValueNames(agent: string): Promise<readonly string[]> {
  if (!isTauri()) return [];
  const status = await invoke<{ names: string[] } | null>(
    "agent_mcp_env_status",
    { agent },
  );
  return status?.names ?? [];
}

const GENERATIONS = "buzz.agents.mcp-values-generation.v1";

function generations(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(GENERATIONS) ?? "{}") as Record<
      string,
      number
    >;
  } catch {
    return {};
  }
}

/** Counts saves of the agent's values here, so a harness that keeps them
 * in a session can tell they changed without reading or hashing them. */
export const mcpGeneration = (agent: string) => generations()[agent] ?? 0;

/** Adds `rows` to the agent's saved values and deletes `remove`, leaving
 * every other value as it is. */
export async function saveMcpValues(
  agent: string,
  rows: readonly Readonly<{ name: string; value: string }>[],
  remove: readonly string[] = [],
) {
  if (!isTauri()) return;
  await invoke("agent_mcp_env_set", { agent, rows, remove });
  const all = generations();
  localStorage.setItem(
    GENERATIONS,
    JSON.stringify({ ...all, [agent]: (all[agent] ?? 0) + 1 }),
  );
}

const queues = new Map<string, Promise<unknown>>();
/** Runs `step` after the agent's earlier saves here, so a cleanup never
 * deletes values another save is staging. */
function serially<T>(agent: string, step: () => Promise<T>): Promise<T> {
  const run = (queues.get(agent) ?? Promise.resolve()).then(step, step);
  queues.set(
    agent,
    run.catch(() => undefined),
  );
  return run;
}

/** Saves `next` as the agent's list: stages `values` (new slots' values,
 * by `envName`) beside the saved ones and checks they're there, then has
 * `publish` save it with the agent's settings. Only once that's confirmed does it delete
 * values that neither `next` nor the list `current` has now uses. A
 * failed or unknown publish deletes none, nor does a `current` that isn't
 * known or changes while it looks, since a newer list may need them. */
export function saveMcp(
  agent: string,
  next: McpList,
  values: readonly Readonly<{ name: string; value: string }>[],
  publish: (list: McpList) => Promise<void>,
  current: () => McpStatus | undefined,
) {
  return serially(agent, async () => {
    if (!next.servers.every(isServer))
      throw new Error("Check this server's settings");
    if (values.length) {
      await saveMcpValues(agent, values);
      const saved = new Set(await mcpValueNames(agent));
      if (isTauri() && !values.every((v) => saved.has(v.name)))
        throw new Error("These values couldn't be saved on this device");
    }
    await publish(next);
    clearMcpFailures(agent);
    const before = current();
    const names = await mcpValueNames(agent).catch(() => undefined);
    const after = current();
    if (
      !names ||
      !before?.ok ||
      !after?.ok ||
      JSON.stringify(before.list) !== JSON.stringify(after.list)
    )
      return;
    const used = [...next.servers, ...after.list.servers].map((s) =>
      slotPrefix(s.slot),
    );
    const unused = names.filter(
      (name) => !used.some((prefix) => name.startsWith(prefix)),
    );
    if (unused.length)
      await saveMcpValues(agent, [], unused).catch(() => undefined);
  });
}

/** What a harness launches with: the enabled servers it may start, minus
 * any whose name the harness's own config already has (that one wins), and
 * the inherited names to turn on. */
export function launchList(
  list: McpList,
  inherited: readonly string[] = [],
): McpList {
  const taken = new Set(inherited);
  return {
    servers: list.servers.filter((s) => s.enabled && !taken.has(s.name)),
    enabledInherited: list.enabledInherited.filter((n) => taken.has(n)),
  };
}

/** The list an agent starts with from its config's `mcpServers`, as
 * `launchList` gives it; without `inherited`, its enabled servers and every
 * name turned on, for a harness that matches them against its own config at
 * launch. A list the owner didn't publish starts none: the Settings tab
 * says why. */
export function startList(
  config: unknown,
  inherited?: readonly string[],
): McpList {
  const check = mcpStatus(config);
  if (!check.ok) return EMPTY_LIST;
  if (inherited) return launchList(check.list, inherited);
  return {
    servers: check.list.servers.filter((s) => s.enabled),
    enabledInherited: check.list.enabledInherited,
  };
}

const names = (s: McpServer) => (s.transport === "stdio" ? s.env : s.headers);

/** Claude Code's `--mcp-config` servers: values as `${VAR}` references,
 * which it expands from the process environment, so none is in its args. */
export function claudeServers(list: McpList) {
  const ref = (s: McpServer) =>
    Object.fromEntries(names(s).map((n) => [n, `\${${envName(s.slot, n)}}`]));
  return Object.fromEntries(
    list.servers.map((s) => [
      s.name,
      s.transport === "stdio"
        ? { type: "stdio", command: s.command, args: s.args, env: ref(s) }
        : { type: "http", url: s.url, headers: ref(s) },
    ]),
  );
}

/** A server's values by name, from `mcpValues`; an unset one is empty. */
export const valuesOf = (
  s: McpServer,
  values: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    names(s).map((n) => [n, values[envName(s.slot, n)] ?? ""]),
  );

/** ACP `mcpServers` entries, values included: the protocol message is
 * where an ACP agent takes them. */
export function acpServers(
  list: McpList,
  values: Readonly<Record<string, string>>,
) {
  const pairs = (s: McpServer) =>
    Object.entries(valuesOf(s, values)).map(([name, value]) => ({
      name,
      value,
    }));
  return list.servers.map((s) =>
    s.transport === "stdio"
      ? { name: s.name, command: s.command, args: s.args, env: pairs(s) }
      : { type: "http" as const, name: s.name, url: s.url, headers: pairs(s) },
  );
}

// Why each of an agent's servers failed to start in its latest session, by
// name, kept in memory here only: a harness replaces it each session.
const failures = new Map<string, Readonly<Record<string, string>>>();
const listeners = new Set<() => void>();
const NONE: Readonly<Record<string, string>> = {};

/** Why the agent's servers failed to start, by name. */
export const mcpFailures = (agent: string) => failures.get(agent) ?? NONE;

export function subscribeMcpFailures(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function setFailures(agent: string, next: Readonly<Record<string, string>>) {
  if (JSON.stringify(next) === JSON.stringify(mcpFailures(agent))) return;
  if (Object.keys(next).length) failures.set(agent, next);
  else failures.delete(agent);
  for (const listener of listeners) listener();
}

export const clearMcpFailures = (agent: string) => setFailures(agent, NONE);

const MAX_REASON = 160;

/** A harness's start error made safe to show: without the harness's own
 * prefix, with any of `secrets` (the server's values) redacted, on one line
 * and short. */
export function sanitizeMcpError(raw: string, secrets: Iterable<string> = []) {
  let text = raw.replace(
    /^MCP client for `[^`]*` failed to start: (MCP startup failed: )?/,
    "",
  );
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    if (secret.length >= 4) text = text.split(secret).join("[redacted]");
  text = text.replace(/\s+/g, " ").trim() || "unknown error";
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text;
}

/** Records the failures a harness reported for a session started on
 * `list`: only the agent's own servers, the one filter every harness
 * shares, each reason sanitized against `values` (`mcpValues`). */
export function reportMcpFailures(
  agent: string,
  list: McpList,
  reported: Readonly<Record<string, string>>,
  values: Readonly<Record<string, string>> = {},
) {
  const secrets = Object.values(values);
  const own = new Set(list.servers.map((s) => s.name));
  const next = Object.fromEntries(
    Object.entries(reported)
      .filter(([name]) => own.has(name))
      .map(([name, error]) => [name, sanitizeMcpError(error, secrets)]),
  );
  setFailures(agent, next);
  return next;
}

/** The line that tells an agent which of its servers failed, or "". */
export function mcpFailureNote(failed: Readonly<Record<string, string>>) {
  const entries = Object.entries(failed);
  return entries.length
    ? `These MCP servers failed to start, so their tools are unavailable: ${entries
        .map(([name, why]) => `${name} (${why})`)
        .join(", ")}. Tell the person if they need them.`
    : "";
}

/** How long a first turn waits for the agent's servers to start. */
export const MCP_SETTLE_MS = 3_000;

/** Waits while `starting` holds, for at most `MCP_SETTLE_MS`; `signal`
 * ends it at once. */
export async function untilMcpSettled(
  starting: () => boolean | Promise<boolean>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });
  // A synchronous `starting` wins every race, so the time limit is a flag.
  let done = false;
  const over = new Promise<false>((resolve) => {
    deadline = setTimeout(() => {
      done = true;
      resolve(false);
    }, MCP_SETTLE_MS);
  });
  const settled = Promise.race([over, aborted]);
  settled.catch(() => undefined);
  try {
    while (!done && (await Promise.race([starting(), settled])))
      await Promise.race([
        new Promise((resolve) => {
          poll = setTimeout(resolve, 250);
        }),
        settled,
      ]);
  } finally {
    clearTimeout(deadline);
    clearTimeout(poll);
    signal?.removeEventListener("abort", abort);
  }
}
