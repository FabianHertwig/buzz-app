// The MCP servers in Claude Code's own user config, which the owner can turn
// on for an agent: every launch is strict, and is given the definitions of
// those turned on. Claude keeps user-scope servers in
// `~/.claude.json` and local-scope ones under that file's
// `projects[<folder>]`; a project's `.mcp.json` is the workspace's, not the
// owner's, so none of its servers is offered.
import type { McpInherited } from "../../features/agents/mcp-servers";

type ReadFile = (
  path: string,
  options?: Readonly<{ cwd?: string }>,
) => Promise<Uint8Array>;

/** `readFile` with Claude Code's own config read where Claude Code reads
 * it: with `CLAUDE_CONFIG_DIR` set, that folder holds `.claude.json` and
 * stands in for `~/.claude`. `folder` gives the variable's value, or `null`
 * when it isn't set. */
export function claudeConfigRead(
  readFile: ReadFile,
  folder: () => Promise<string | null>,
): ReadFile {
  return async (path, options) => {
    const inside =
      path === "~/.claude.json"
        ? "/.claude.json"
        : path.startsWith("~/.claude/")
          ? path.slice("~/.claude".length)
          : undefined;
    const dir = inside === undefined ? null : await folder();
    return readFile(dir === null ? path : `${dir}${inside}`, options);
  };
}

/** A config file, parsed: undefined when it isn't there, `null` when it
 * can't be read or parsed, which is not the same as an empty config. */
async function json(readFile: ReadFile, path: string): Promise<unknown> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path);
  } catch (error) {
    // The host's one way of saying the file isn't there.
    return String(error).includes("No such file") ? undefined : null;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) ?? {};
  } catch {
    return null;
  }
}

/** The `mcpServers` table in a parsed config; empty when absent. */
function table(config: unknown): Readonly<Record<string, unknown>> {
  const servers = (config as { mcpServers?: unknown } | undefined)?.mcpServers;
  return servers && typeof servers === "object"
    ? (servers as Record<string, unknown>)
    : {};
}

const sorted = (value: unknown) =>
  value && typeof value === "object" ? Object.keys(value).sort() : [];

/** What Claude Code starts a server with, without the values of its
 * variables or headers. */
function definition(server: unknown) {
  const s = (server ?? {}) as Record<string, unknown>;
  return [
    s.type ?? null,
    s.command ?? null,
    s.args ?? null,
    s.url ?? null,
    s.disabled ?? null,
    sorted(s.env),
    sorted(s.headers),
  ];
}

/** One read of `~/.claude.json`, which every folder's snapshot can share. */
export const claudeUserConfig = (readFile: ReadFile) =>
  json(readFile, "~/.claude.json");

export type ClaudeSnapshot = Readonly<{
  servers: readonly McpInherited[];
  /** Each server's definition as its config has it, secrets included, by
   * name: for a launch's `--mcp-config`, never a print. */
  definitions: Readonly<Record<string, unknown>>;
  /** The definitions of the servers `on` names, without secrets; undefined
   * when a file couldn't be parsed. */
  print: (on: readonly string[]) => string | undefined;
}>;

const PLUGIN_ROOT = `\${CLAUDE_PLUGIN_ROOT}`;

/** `value` with every `${CLAUDE_PLUGIN_ROOT}` in its strings made `root`,
 * as Claude Code expands a plugin's definitions. */
function rooted(value: unknown, root: string): unknown {
  if (typeof value === "string") return value.replaceAll(PLUGIN_ROOT, root);
  if (Array.isArray(value)) return value.map((v) => rooted(v, root));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, rooted(v, root)]),
    );
  return value;
}

const plain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** A plugin's server file's servers, wrapped in `mcpServers` or not, as
 * Claude Code reads it; `null` when it can't be used. */
const serverFile = (file: unknown) =>
  file === undefined
    ? {}
    : plain(file)
      ? plain(file.mcpServers)
        ? file.mcpServers
        : file
      : null;

/** The servers `plugin.json`'s `mcpServers` gives: inline, or files by
 * relative paths inside `root`; `null` for any other shape, a path out of
 * `root` or a file that can't be used. */
async function manifestServers(
  readFile: ReadFile,
  root: string,
  inline: unknown,
): Promise<Record<string, unknown> | null> {
  if (inline === undefined) return {};
  if (plain(inline)) return inline;
  const entries = Array.isArray(inline) ? inline : [inline];
  const servers: Record<string, unknown> = {};
  for (const entry of entries) {
    if (plain(entry)) {
      Object.assign(servers, entry);
      continue;
    }
    if (
      typeof entry !== "string" ||
      entry.startsWith("/") ||
      entry.split(/[\\/]/).includes("..")
    )
      return null;
    const file = serverFile(await json(readFile, `${root}/${entry}`));
    if (!file) return null;
    Object.assign(servers, file);
  }
  return servers;
}

/** A plugin server as Claude Code starts it: `${CLAUDE_PLUGIN_ROOT}` made
 * `root`, and a command given it in its environment too. */
function pluginServer(server: unknown, root: string): unknown {
  const s = rooted(server, root);
  if (!plain(s) || s.url !== undefined) return s;
  return {
    ...s,
    env: { ...(plain(s.env) ? s.env : {}), CLAUDE_PLUGIN_ROOT: root },
  };
}

/** The MCP servers of the Claude Code plugins the owner's own settings
 * enable and installed for the user, named as Claude names them,
 * `plugin:<plugin>:<server>`: a project's settings and installs, which a
 * workspace can write, add none. Claude keeps these in files it doesn't
 * document, so any that can't be read or parsed gives none: `null`, which
 * leaves the restart check alone. */
async function claudePlugins(
  readFile: ReadFile,
): Promise<Record<string, unknown> | null> {
  const [settings, installed] = await Promise.all([
    json(readFile, "~/.claude/settings.json"),
    json(readFile, "~/.claude/plugins/installed_plugins.json"),
  ]);
  if (installed === null || settings === null) return null;
  if (installed === undefined) return {};
  const enabled: Record<string, unknown> = {
    ...(settings as { enabledPlugins?: object } | undefined)?.enabledPlugins,
  };
  const plugins = (installed as { plugins?: unknown }).plugins;
  if (!plain(plugins)) return null;
  const servers: Record<string, unknown> = {};
  for (const [id, installs] of Object.entries(plugins)) {
    if (enabled[id] !== true || !Array.isArray(installs)) continue;
    const install = installs.find((i) => i?.scope === "user") as
      | { installPath?: unknown }
      | undefined;
    if (!install) continue;
    const root = install.installPath;
    if (typeof root !== "string") return null;
    const [file, manifest] = await Promise.all([
      json(readFile, `${root}/.mcp.json`),
      json(readFile, `${root}/.claude-plugin/plugin.json`),
    ]);
    if (manifest === null || (manifest !== undefined && !plain(manifest)))
      return null;
    const listed = serverFile(file);
    const inline = await manifestServers(readFile, root, manifest?.mcpServers);
    if (!listed || !inline) return null;
    const name =
      typeof manifest?.name === "string" && manifest.name
        ? manifest.name
        : id.split("@")[0];
    for (const [server, definition] of Object.entries({
      ...listed,
      ...inline,
    }))
      servers[`plugin:${name}:${server}`] = pluginServer(definition, root);
  }
  return servers;
}

/** The servers in the owner's own files: `~/.claude.json` and, for a
 * session in `cwd`, its local scope there (keyed by the folder's absolute
 * path, which `resolve` gives), then their plugins'. A workspace's own
 * `.mcp.json` is never read: a file an agent can write could otherwise
 * replace a server the owner turned on. A name in more than one is listed
 * once, from the first, as Claude Code ranks them: local, then user.
 * `user` is a shared read of `~/.claude.json`. */
export async function claudeSnapshot(
  readFile: ReadFile | undefined,
  cwd?: string,
  resolve?: (path: string) => Promise<string>,
  user?: Promise<unknown>,
): Promise<ClaudeSnapshot> {
  if (!readFile) return { servers: [], definitions: {}, print: () => "[]" };
  const [mine, folder] = await Promise.all([
    user ?? claudeUserConfig(readFile),
    cwd && resolve ? resolve(cwd).catch(() => undefined) : undefined,
  ]);
  const projects = (mine as { projects?: Record<string, unknown> } | undefined)
    ?.projects;
  const local =
    folder && projects && Object.hasOwn(projects, folder)
      ? projects[folder]
      : undefined;
  const plugins = await claudePlugins(readFile);
  const tables = [
    [local, "From your Claude Code config for this folder"],
    [mine, "From your Claude Code config"],
    [{ mcpServers: plugins ?? {} }, "From a Claude Code plugin"],
  ] as const;
  // The names the folder's local scope turned off, as Claude's own toggle
  // does; one marked `disabled` is off too. Each is left out, and hides any
  // server of its name ranked below.
  const disabled = (local as { disabledMcpServers?: unknown } | undefined)
    ?.disabledMcpServers;
  const off = Array.isArray(disabled) ? disabled : [];
  const seen = new Set<string>();
  const definitions: Record<string, unknown> = {};
  const servers = tables.flatMap(([config, source]) =>
    Object.entries(table(config)).flatMap(([name, server]) => {
      if (seen.has(name)) return [];
      seen.add(name);
      if (
        (server as { disabled?: unknown } | null)?.disabled === true ||
        off.includes(name)
      )
        return [];
      definitions[name] = server;
      return [{ name, source }];
    }),
  );
  // Only the servers turned on start, so only theirs can need a restart.
  const print = (on: readonly string[]) =>
    mine === null || plugins === null
      ? undefined
      : JSON.stringify(
          Object.keys(definitions)
            .filter((name) => on.includes(name))
            .sort()
            .map((name) => [name, definition(definitions[name])]),
        );
  return { servers, definitions, print };
}

/** The inherited servers alone. */
export const claudeInherited = async (
  ...args: Parameters<typeof claudeSnapshot>
): Promise<readonly McpInherited[]> => (await claudeSnapshot(...args)).servers;

/** Reads a settings request already made, for `claudeChanged` to share:
 * its read of `~/.claude.json` and the prints of the folders it read. */
export type ClaudeReads = Readonly<{
  user: Promise<unknown>;
  folders: ReadonlyMap<string, Promise<ClaudeSnapshot>>;
}>;

/** Whether any process `started` with other servers than its folder has
 * now. Each folder is read once, sharing one read of `~/.claude.json` and
 * any of `reads`; a print that can't be read, then or now, counts as
 * unchanged. */
export async function claudeChanged(
  readFile: ReadFile | undefined,
  started: readonly Readonly<{
    folder: string;
    on: readonly string[];
    print: Promise<string | undefined>;
  }>[],
  resolve?: (path: string) => Promise<string>,
  reads?: ClaudeReads,
): Promise<boolean> {
  if (!readFile || !started.length) return false;
  const user = reads?.user ?? claudeUserConfig(readFile);
  const now = new Map(reads?.folders);
  const fresh = (folder: string) => {
    let snapshot = now.get(folder);
    if (!snapshot) {
      snapshot = claudeSnapshot(readFile, folder, resolve, user);
      now.set(folder, snapshot);
    }
    return snapshot;
  };
  const changed = await Promise.all(
    started.map(async ({ folder, on, print }) => {
      const [then, snapshot] = await Promise.all([print, fresh(folder)]);
      const current = snapshot.print(on);
      return then !== undefined && current !== undefined && then !== current;
    }),
  );
  return changed.some(Boolean);
}
