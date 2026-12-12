// The `Host` bundled harnesses run on in buzz-agent-host: real processes,
// files and a loopback MCP server, from Node instead of the desktop's native
// side. One install of each harness is on PATH, and credentials come from the
// environment, so there is no managed copy or login flow.
import {
  type ChildProcess,
  execFile,
  spawn as start,
} from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { arch, platform } from "node:process";
import { isAbsolute, join, resolve } from "node:path";
import type {
  Host,
  HostFileWrites,
  HostManaged,
  HostMcpServer,
  HostProcess,
  HostProcessOptions,
  McpHandler,
} from "../features/host/service";

/** What each manifest process id starts here. */
const PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  goose: [process.env.GOOSE_BIN ?? "goose", "acp"],
  codex: [process.env.CODEX_BIN ?? "codex"],
  claude: [process.env.CLAUDE_BIN ?? "claude"],
};
/** The one install on PATH, as the version every managed process reports. */
const INSTALLED = "installed";
/** Variables every tool gets: locale, paths, TLS and proxies. */
const BASELINE =
  /^(PATH|HOME|USER|SHELL|TERM|TZ|TMPDIR|LANG|LC_\w+|XDG_\w+|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS|GIT_SSL_CAINFO|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy)$/;
/** Each tool's own variables, on top of the baseline. */
const OWN: Readonly<Record<string, RegExp>> = {
  goose:
    /^(GOOSE_\w+|(OPENAI|ANTHROPIC|DATABRICKS|GOOGLE|GEMINI|AZURE_OPENAI|OPENROUTER|OLLAMA|LITELLM|XAI|GROQ|AWS)_\w+)$/,
  codex: /^(CODEX_\w+|OPENAI_\w+)$/,
  // Bedrock and Vertex sign in with their cloud's variables.
  claude:
    /^(CLAUDE_\w+|ANTHROPIC_\w+|AWS_\w+|CLOUD_ML_\w+|GOOGLE_\w+|VERTEX_\w+)$/,
};
/** Pinned tools never update themselves here. */
const PINNED: Readonly<Record<string, Record<string, string>>> = {
  claude: {
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  },
};

/** The operator's own choices a manifest's unset (`null`) leaves in place:
 * the desktop clears goose's provider and model so its settings pick them,
 * but here they come from the operator unless the settings name one. */
const OPERATOR: Readonly<Record<string, readonly string[]>> = {
  goose: ["GOOSE_PROVIDER", "GOOSE_MODEL"],
};

/** What `status` reports for a tool: whether its program runs, and whether
 * the credentials it signs in with are set. */
export function signedIn(id: string, from: NodeJS.ProcessEnv) {
  const set = (pattern: RegExp) =>
    Object.keys(from).some((name) => pattern.test(name) && from[name]);
  switch (id) {
    case "goose":
      return (
        (!!from.GOOSE_PROVIDER && credential(from)) ||
        // goose's own config path (`config/paths.rs`).
        existsSync(
          from.GOOSE_PATH_ROOT
            ? join(from.GOOSE_PATH_ROOT, "config", "config.yaml")
            : join(
                from.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
                "goose",
                "config.yaml",
              ),
        )
      );
    case "codex":
      return (
        set(/^(OPENAI_API_KEY|CODEX_API_KEY)$/) ||
        existsSync(
          join(from.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
        )
      );
    case "claude":
      return (
        set(
          /^(ANTHROPIC_API_KEY|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX)$/,
        ) ||
        (!!from.ANTHROPIC_AUTH_TOKEN && !!from.ANTHROPIC_BASE_URL)
      );
    default:
      return false;
  }
}
/** A provider credential goose can sign in with: a key, token or host. */
const credential = (from: NodeJS.ProcessEnv) =>
  Object.keys(from).some(
    (name) =>
      !name.startsWith("GOOSE_") &&
      OWN.goose?.test(name) &&
      /_(API_KEY|TOKEN|HOST|ENDPOINT|PROFILE|ACCESS_KEY_ID)$/.test(name) &&
      from[name],
  );
export function toolStatus(
  id: string,
  from: NodeJS.ProcessEnv = process.env,
): Promise<"ready" | "missing" | "signed out"> {
  const [command = ""] = PROGRAMS[id] ?? [];
  return new Promise((done) =>
    execFile(command, ["--version"], { env: toolEnv(id, from) }, (error) =>
      done(error ? "missing" : signedIn(id, from) ? "ready" : "signed out"),
    ),
  );
}

/** The environment one tool is started with. */
export function toolEnv(
  id: string,
  from: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const own = OWN[id];
  const env: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(from))
    if (BASELINE.test(name) || own?.test(name)) env[name] = value;
  return { ...env, ...PINNED[id] };
}
const MAX_BODY = 16 * 1024 * 1024;
/** Unattended safeguards: a runaway output line, a turn that goes quiet,
 * and a tool that keeps crashing. */
export type Limits = Readonly<{ maxLine: number; idleMs: number }>;
const LIMITS: Limits = { maxLine: 10 * 1024 * 1024, idleMs: 30 * 60_000 };
const CRASHES = 5;
const CRASH_WINDOW_MS = 10 * 60_000;
const crashes = new Map<string, number[]>();

/** Refuses a tool that crashed `CRASHES` times in the last window. */
function breaker(id: string, now = Date.now()) {
  const recent = (crashes.get(id) ?? []).filter(
    (at) => now - at < CRASH_WINDOW_MS,
  );
  crashes.set(id, recent);
  if (recent.length >= CRASHES)
    throw new Error(
      `${id} crashed ${CRASHES} times in ten minutes; waiting before starting it again`,
    );
}

const message = (line: string): Record<string, unknown> | undefined => {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

/** The turns a tool has open, in the three protocols the harnesses speak:
 * an ACP `session/prompt` until its answer, a Codex `turn/start` until
 * `turn/completed`, a Claude Code `user` message until its `result`. */
export class Turns {
  private readonly prompts = new Set<unknown>();
  /** Codex `turn/start` requests not yet answered. */
  private readonly starts = new Set<unknown>();
  private codex = false;
  /** Claude folds steering into the open turn, which one `result` ends. */
  private claude = false;
  get open() {
    return this.prompts.size > 0 || this.codex || this.claude;
  }
  sent(line: string) {
    const sent = message(line);
    if (sent?.method === "session/prompt" && sent.id !== undefined)
      this.prompts.add(sent.id);
    else if (sent?.method === "turn/start") {
      this.codex = true;
      this.starts.add(sent.id);
    } else if (sent?.type === "user") this.claude = true;
  }
  heard(line: string) {
    const heard = message(line);
    if (heard?.method === "turn/completed") this.codex = false;
    else if (heard?.type === "result") this.claude = false;
    else if (heard && heard.method === undefined) {
      this.prompts.delete(heard.id);
      // A refused `turn/start` never opens its turn.
      if (this.starts.delete(heard.id) && heard.error !== undefined)
        this.codex = false;
    }
  }
}

/** Splits a stream into lines, giving each whole one and the length of the
 * one still unfinished. */
function lines(each: (line: string) => void) {
  let rest = "";
  return (data: string) => {
    const parts = (rest + data).split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) each(line);
    return rest.length;
  };
}

const expand = (path: string, cwd?: string): string =>
  path.startsWith("~/")
    ? resolve(homedir(), path.slice(2))
    : resolve(cwd ? expand(cwd) : homedir(), path);

/** Signals the tool's whole process group, so its children stop too. */
function signal(child: ChildProcess, name: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (child.pid && process.platform !== "win32")
      process.kill(-child.pid, name);
    else child.kill(name);
  } catch {
    child.kill(name);
  }
}

export function spawn(id: string, options: HostProcessOptions = {}) {
  const program = PROGRAMS[id];
  if (!program) return Promise.reject(new Error(`No process ${id} here`));
  return startTool(id, program, spawnEnv(id, options), options);
}

/** A tool's environment with its manifest's variables applied. */
export function spawnEnv(
  id: string,
  options: HostProcessOptions,
  from: NodeJS.ProcessEnv = process.env,
) {
  const env = toolEnv(id, from);
  for (const [name, value] of Object.entries(options.env ?? {}))
    if (value !== null || !OPERATOR[id]?.includes(name))
      env[name] = value ?? undefined;
  // The operator's key is the saved one here, so it is set after `env`.
  if (options.secrets?.includes("anthropic-api-key"))
    env.ANTHROPIC_API_KEY = from.ANTHROPIC_API_KEY;
  return env;
}

/** Starts `program` as tool `id` under the unattended safeguards. */
export function startTool(
  id: string,
  [command = "", ...args]: readonly string[],
  env: NodeJS.ProcessEnv,
  options: HostProcessOptions,
  limits: Limits = LIMITS,
): Promise<HostProcess> {
  try {
    breaker(id);
  } catch (error) {
    return Promise.reject(error);
  }
  const child = start(command, [...args, ...(options.args ?? [])], {
    cwd: options.cwd && expand(options.cwd),
    env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  /** Only a tool given work can crash: a probe such as `auth status` exits
   * non-zero as its answer. */
  let worked = false;
  let stopping = false;
  const stop = (name: NodeJS.Signals) => {
    stopping = true;
    signal(child, name);
  };
  const halt = (why: string) => {
    process.stderr.write(`${id}: ${why}; stopping it\n`);
    stop("SIGKILL");
  };
  // While a turn is open, the tool must say something every `idleMs`.
  const turns = new Turns();
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    clearTimeout(quiet);
    if (turns.open)
      quiet = setTimeout(
        () => halt("a turn went quiet for too long"),
        limits.idleMs,
      );
  };
  const sent = lines((line) => turns.sent(line));
  const heard = lines((line) => {
    if (line.length > limits.maxLine) halt("an output line passed its limit");
    turns.heard(line);
  });
  const exited = new Promise<number | null>((done) => {
    child.once("exit", (code) => {
      clearTimeout(quiet);
      if (worked && !stopping && code !== 0) crashes.get(id)?.push(Date.now());
      done(code);
    });
    child.once("error", () => done(null));
  });
  child.stdout?.setEncoding("utf8").on("data", (data: string) => {
    if (stopping) return;
    if (heard(data) > limits.maxLine)
      return halt("an output line passed its limit");
    if (stopping) return;
    watch();
    options.onStdout?.(data);
  });
  child.stderr
    ?.setEncoding("utf8")
    .on("data", (data: string) =>
      options.onStderr ? options.onStderr(data) : process.stderr.write(data),
    );
  const write = (data: string) =>
    new Promise<void>((done, fail) => {
      worked = true;
      sent(data);
      watch();
      child.stdin?.write(data, (error) => (error ? fail(error) : done()));
    });
  return Promise.resolve({
    write,
    end: async (data) => {
      if (data) await write(data);
      child.stdin?.end();
    },
    kill: async () => {
      stop("SIGTERM");
      const timer = setTimeout(() => stop("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    },
    exited,
  });
}

/** A Streamable HTTP MCP endpoint answering each POST with one JSON body. */
export function serveMcp(handler: McpHandler): Promise<HostMcpServer> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (header: string | undefined) => {
    const given = Buffer.from(header ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const server = createServer(async (request, response) => {
    if (
      request.method !== "POST" ||
      request.url !== "/mcp" ||
      !authorized(request.headers.authorization)
    ) {
      response.writeHead(request.method === "POST" ? 401 : 405).end();
      return;
    }
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      if (body.length > MAX_BODY) return void response.writeHead(413).end();
    }
    try {
      const answer = await handler(JSON.parse(body));
      if (answer === undefined) return void response.writeHead(202).end();
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(answer));
    } catch {
      response.writeHead(400).end();
    }
  });
  const closed = new Promise<void>((done) => server.once("close", done));
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      done({
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
        close: () =>
          new Promise((stopped) => {
            server.close(() => stopped());
            server.closeAllConnections();
          }),
        closed,
      });
    });
  });
}

/** One lock per name, for this process only. */
function locks() {
  const held = new Map<string, Promise<void>>();
  return async (name: string) => {
    while (held.has(name)) await held.get(name);
    let release = () => {};
    held.set(name, new Promise<void>((done) => (release = done)));
    return async () => {
      held.delete(name);
      release();
    };
  };
}

/** Managed processes as the one install on PATH: nothing to download,
 * switch or prune. */
function managed(): HostManaged {
  const lock = locks();
  return {
    install: () => Promise.resolve("already-installed"),
    current: () => Promise.resolve(INSTALLED),
    use: () =>
      Promise.resolve({ previous: INSTALLED, pruned: [], skipped: [] }),
    lock: (processId, name) => lock(`${processId}/${name}`),
  };
}

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT"
    ? new Error(`No such file: ${(error as NodeJS.ErrnoException).path}`)
    : error;

/** The file writes bundled harnesses get, kept off `Host`. */
export const nodeFileWrites: HostFileWrites = {
  async writeFile(path, bytes) {
    const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, bytes, { mode: 0o600 });
    await rename(temp, path);
  },
  async copyFile(from, to, options = {}) {
    const source = options.followFrom ? await realpath(from) : from;
    const before = await stat(to).catch(() => undefined);
    if (options.noClobber && before) return false;
    if (
      options.unchanged &&
      (before?.size !== options.unchanged.size ||
        before.mtimeMs !== options.unchanged.mtimeMs)
    )
      return false;
    if (options.replaceLink) await rm(to, { force: true });
    let bytes = await readFile(source);
    if (options.ensureTrailingNewline && bytes.length && bytes.at(-1) !== 10)
      bytes = Buffer.concat([bytes, Buffer.from("\n")]);
    await nodeFileWrites.writeFile(to, bytes);
    if (options.keepMtime) {
      const { atime, mtime } = await stat(source);
      await utimes(to, atime, mtime);
    }
    return true;
  },
  removeFile: (path) => rm(path, { force: true }),
  deletePrivate: (path) => rm(path, { recursive: true, force: true }),
  async link(target, path) {
    await symlink(target, path).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  },
};

/** Files under `dir`, at any depth, whose names end in `suffix`. */
async function listFiles(
  dir: string,
  { suffix }: Readonly<{ suffix: string }>,
) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return { path, mtimeMs: (await stat(path)).mtimeMs };
      }),
  );
}

/** The `Host` of a buzz-agent-host whose private folders are under `root`. */
export const nodeHost = (root: string): Host => ({
  headless: true,
  runCommand: () => Promise.resolve(null),
  async request({ url, method, headers, body, timeoutMs = 30_000 }) {
    const response = await fetch(url, {
      method: method ?? "GET",
      headers: headers ?? {},
      body: body ?? null,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    };
  },
  spawn,
  serveMcp,
  readFile: async (path, options) =>
    new Uint8Array(
      await readFile(expand(path, options?.cwd)).catch((error) => {
        throw missing(error);
      }),
    ),
  async resolveDirectory(path, options) {
    const full = expand(path);
    if (!isAbsolute(full)) throw new Error("Not an absolute path");
    if (options?.create !== false) await mkdir(full, { recursive: true });
    else if (!(await stat(full)).isDirectory())
      throw new Error("Not a directory");
    return realpath(full);
  },
  proxyEnvironment: () =>
    Promise.resolve({
      lists: [process.env.NO_PROXY ?? "", process.env.no_proxy ?? ""],
      proxied: [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
      ].some((name) => process.env[name]),
    }),
  managed: managed(),
  platform: () =>
    Promise.resolve({
      os:
        platform === "darwin"
          ? "macos"
          : platform === "win32"
            ? "windows"
            : platform,
      arch: arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch,
    }),
  envFolder: (_processId, name) => {
    const value = process.env[name];
    return Promise.resolve(value && isAbsolute(value) ? value : null);
  },
  envPresent: (_processId, name) => Promise.resolve(!!process.env[name]),
  async privateFolder(name) {
    const path = join(root, "private", name);
    await mkdir(path, { recursive: true, mode: 0o700 });
    return path;
  },
  async stat(path) {
    const found = await stat(expand(path)).catch((error) => {
      throw missing(error);
    });
    if (!found.isFile()) throw new Error(`${path} is not a file`);
    const { size, mtimeMs, ctimeMs, dev, ino } = found;
    return { size, mtimeMs, ctimeMs, fileId: `${dev}:${ino}` };
  },
  async readFilePage(path, start, end) {
    const file = await open(expand(path)).catch((error) => {
      throw missing(error);
    });
    try {
      const bytes = new Uint8Array(Math.max(0, end - start));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
      return {
        bytes: bytes.subarray(0, bytesRead),
        size: (await file.stat()).size,
      };
    } finally {
      await file.close();
    }
  },
  listFiles: (dir, options) => listFiles(expand(dir), options),
  listEntries: (dir) => readdir(expand(dir)),
  readLink: (path) => readlink(expand(path)).catch(() => null),
});
