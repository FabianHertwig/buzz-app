import { type Mock, vi } from "vitest";
import { createHash } from "node:crypto";
// A stand-in for the `claude` binary's stream-json protocol, and the
// plugin's native steps run for real, for tests.
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { type ClaudeNative, claudeNative, type NativeHost } from "./native";
import type {
  HostProcess,
  HostProcessOptions,
} from "../../features/host/service";
import type { Spawn } from "./claude";

export type FakeClaude = {
  id: string;
  options: HostProcessOptions;
  /** Every JSON message written to its stdin. */
  received: Record<string, unknown>[];
  /** User messages it has taken, in order. */
  prompts: string[];
  /** The session's effort, which `apply_flag_settings` changes. */
  effort: string;
  /** The effort each user message was taken at. */
  efforts: string[];
  /** The session's model, which `set_model` changes. */
  model: string;
  /** The model each user message was taken on. */
  models: string[];
  /** Its user settings file's env, which a test may rewrite as a running
   * Claude reloads it. */
  env: Record<string, string>;
  /** Its flag layer's env, which `apply_flag_settings` replaces whole. */
  flagEnv: Record<string, string> | undefined;
  /** A managed policy's env, which outranks the flag layer. */
  policyEnv?: Record<string, string>;
  /** The env in effect: user, then flag, then policy. */
  effective(): Record<string, string>;
  /** The custom headers each user message was taken with. */
  headers: (string | undefined)[];
  /** When set, an `apply_flag_settings` that sets env is refused. */
  refuseEnv?: boolean;
  /** What its `mcp_status` answer lists. */
  mcpServers?: Record<string, unknown>[];
  /** When set, `list_models` returns this catalog; unset mimics an older
   * Claude without `list_models`. */
  catalog?: readonly Record<string, unknown>[];
  /** Control requests of this subtype, or that this picks, go unanswered
   * until `answerLate()`. */
  withhold?:
    | string
    | ((request: Record<string, unknown>) => boolean)
    | undefined;
  /** Takes the withheld control requests, as a late Claude would. */
  answerLate(): void;
  /** The `account.apiProvider` its `initialize` answer reports. */
  apiProvider: string;
  /** When set, a turn stays open until `finish()`. */
  hold: boolean;
  killed: boolean;
  /** When set, an `interrupt` request is answered with this error. */
  interruptError?: string;
  /** When false, a kill is only a request; the test calls `exit()`. */
  exitOnKill: boolean;
  /** The agents its Buzz credential was asked to act as, in order. */
  actedAs: Readonly<{ pubkey: string; relay: string }>[];
  emit(message: Record<string, unknown>): void;
  finish(result?: Readonly<{ error?: string }>): void;
  exit(code: number | null, stderr?: string): void;
};

/** The models the fake lists, as Claude's `initialize` answer does. */
export const MODELS = [
  { value: "default", resolvedModel: "claude-opus-5-5" },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "haiku",
    resolvedModel: "claude-haiku-5-5",
    supportsEffort: true,
    supportedEffortLevels: ["low", "high"],
  },
  { value: "legacy", resolvedModel: "claude-legacy-1", supportsEffort: false },
];
const resolved = (model: string) =>
  MODELS.find((item) => item.value === model)?.resolvedModel ?? model;

/** The processes that run Claude: Buzz's copy, and the pinned protected
 * release on the Mac `platform` reports. */
export const CLAUDES: ReadonlySet<string> = new Set([
  "claude",
  "claude-protected-arm64",
]);

/** `claude auth status --json` where the person has no Claude setup of
 * their own, as Claude answers it: its JSON, then exit 1. */
export function signedOut(options: HostProcessOptions = {}): HostProcess {
  options.onStdout?.('{"loggedIn": false, "authMethod": "none"}\n');
  return {
    write: async () => {},
    end: async () => {},
    kill: async () => {},
    exited: Promise.resolve(1),
  };
}

/** A spawn whose Claude processes answer like Claude, on an Apple silicon
 * Mac. Sessions named in `known` (or created by a process) can be resumed;
 * others fail to load. Each starts with `env` as its settings' env and
 * reports `apiProvider` at `initialize`; `inheritedHeaders` answers
 * `inherited`, or fails for "fail". */
export function fakeSpawn(
  known = new Set<string>(),
  env: Readonly<Record<string, string>> = {},
  {
    apiProvider = "firstParty",
    inherited = "unset",
  }: { apiProvider?: string; inherited?: "set" | "unset" | "fail" } = {},
) {
  const processes: FakeClaude[] = [];
  const spawn = async (id: string, options: HostProcessOptions = {}) => {
    // `stepsHost`'s stand-in for the platform.
    if (id === "platform") {
      options.onStdout?.("Darwin arm64\n");
      return {
        write: async () => {},
        end: async () => {},
        kill: async () => {},
        exited: Promise.resolve(0),
      };
    }
    // No setup of the person's own: Claude runs with Buzz's key.
    if (CLAUDES.has(id) && options.args?.[0] === "auth")
      return signedOut(options);
    let resolveExit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => {
      resolveExit = resolve;
    });
    const args = options.args ?? [];
    const flag = (name: string) => {
      const index = args.indexOf(name);
      return index >= 0 ? args[index + 1] : undefined;
    };
    const resume = flag("--resume");
    const session = resume ?? flag("--session-id") ?? "fresh";
    let open = 0;
    let started = false;
    let alive = true;
    const fake: FakeClaude = {
      id,
      options,
      received: [],
      prompts: [],
      effort: "high",
      efforts: [],
      model: flag("--model") ?? "default",
      models: [],
      env: { ...env },
      flagEnv: undefined,
      effective: () => ({ ...fake.env, ...fake.flagEnv, ...fake.policyEnv }),
      apiProvider,
      headers: [],
      hold: false,
      killed: false,
      exitOnKill: true,
      answerLate: () => {},
      actedAs: [],
      emit(message) {
        if (alive) options.onStdout?.(`${JSON.stringify(message)}\n`);
      },
      finish(result = {}) {
        if (!open) return;
        open = 0;
        fake.emit({
          type: "result",
          subtype: result.error ? "error_during_execution" : "success",
          is_error: !!result.error,
          ...(result.error ? { result: result.error } : {}),
          session_id: session,
        });
        // Claude reports idle only when asked to.
        if (options.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS === "1")
          fake.emit({
            type: "system",
            subtype: "session_state_changed",
            state: "idle",
            session_id: session,
          });
      },
      exit(code, stderr) {
        if (!alive) return;
        if (stderr) options.onStderr?.(stderr);
        alive = false;
        resolveExit(code);
      },
    };
    const withheld: Record<string, unknown>[] = [];
    let sent: string | undefined;
    fake.answerLate = () => {
      const withhold = fake.withhold;
      fake.withhold = undefined;
      for (const message of withheld.splice(0)) take(message);
      fake.withhold = withhold;
    };
    processes.push(fake);
    const take = (message: Record<string, unknown>) => {
      fake.received.push(message);
      if (message.type === "control_request") {
        const request = message.request as Record<string, unknown>;
        const { withhold } = fake;
        if (
          typeof withhold === "function"
            ? withhold(request)
            : request.subtype === withhold
        ) {
          withheld.push(message);
          return;
        }
        const level = (request.settings as Record<string, unknown> | undefined)
          ?.effortLevel;
        if (
          request.subtype === "apply_flag_settings" &&
          typeof level === "string"
        )
          fake.effort = level;
        if (request.subtype === "set_model")
          fake.model = flag("--model") ?? "default";
        if (
          request.subtype === "set_model" &&
          typeof request.model === "string"
        )
          fake.model = request.model;
        const env = (request.settings as Record<string, unknown> | undefined)
          ?.env as Record<string, string> | undefined;
        if (request.subtype === "apply_flag_settings" && env) {
          if (fake.refuseEnv) {
            fake.emit({
              type: "control_response",
              response: {
                subtype: "error",
                request_id: message.request_id,
                error: "refused",
              },
            });
            return;
          }
          fake.flagEnv = { ...env };
        }
        if (request.subtype === "interrupt" && fake.interruptError) {
          fake.emit({
            type: "control_response",
            response: {
              subtype: "error",
              request_id: message.request_id,
              error: fake.interruptError,
            },
          });
          return;
        }
        fake.emit({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            ...(request.subtype === "mcp_status"
              ? { response: { mcpServers: fake.mcpServers ?? [] } }
              : {}),
            ...(request.subtype === "list_models" && fake.catalog
              ? { response: { models: fake.catalog } }
              : {}),
            ...(request.subtype === "get_settings"
              ? {
                  response: {
                    applied: {
                      effort: fake.effort,
                      model: resolved(fake.model),
                    },
                    effective: { env: fake.effective() },
                    sources: [
                      { source: "userSettings", settings: { env: fake.env } },
                      ...(fake.flagEnv
                        ? [
                            {
                              source: "flagSettings",
                              settings: { env: fake.flagEnv },
                            },
                          ]
                        : []),
                      ...(fake.policyEnv
                        ? [
                            {
                              source: "policySettings",
                              settings: { env: fake.policyEnv },
                            },
                          ]
                        : []),
                    ],
                  },
                }
              : {}),
            ...(request.subtype === "initialize"
              ? {
                  response: {
                    models: MODELS,
                    account: { apiProvider: fake.apiProvider },
                  },
                }
              : {}),
          },
        });
        return;
      }
      if (message.type !== "user") return;
      if (resume && !known.has(resume)) {
        fake.exit(1, `No conversation found with session ID: ${resume}\n`);
        return;
      }
      const content = (message.message as { content: string }).content;
      fake.prompts.push(content);
      fake.efforts.push(fake.effort);
      fake.models.push(fake.model);
      // As Claude does, a value no settings set any more stays in its env.
      sent = fake.effective().ANTHROPIC_CUSTOM_HEADERS ?? sent;
      fake.headers.push(sent);
      if (!started) {
        started = true;
        known.add(session);
        fake.emit({
          type: "system",
          subtype: "init",
          session_id: session,
          model: resolved(fake.model),
        });
      }
      open++;
      if (args.includes("--replay-user-messages"))
        fake.emit({ ...message, isReplay: true, session_id: session });
      fake.emit({
        type: "assistant",
        session_id: session,
        message: { content: [{ type: "text", text: `ok: ${content}` }] },
      });
      if (!fake.hold) fake.finish();
    };
    const process: HostProcess = {
      write: async (data) => {
        if (!alive) throw new Error("Process has exited");
        for (const line of data.split("\n").filter(Boolean))
          take(JSON.parse(line));
      },
      end: async () => undefined,
      kill: async () => {
        fake.killed = true;
        if (fake.exitOnKill) fake.exit(null);
      },
      ...(options.agentCredential && {
        actAs: async (agent: Readonly<{ pubkey: string; relay: string }>) => {
          fake.actedAs.push(agent);
        },
      }),
      exited,
    };
    // Output that arrives before spawn returns is buffered by the caller.
    // Claude answers `--version` and exits, as other processes do.
    if (!CLAUDES.has(id) || args[0] === "--version")
      queueMicrotask(() => fake.exit(0));
    return process;
  };
  const inheritedHeaders = async () => {
    if (inherited === "fail") throw new Error("check failed");
    return inherited === "set";
  };
  return { spawn, processes, known, inheritedHeaders };
}

/** Lets queued promise callbacks run. */
/** Claude's full list of live background tasks, as it sends one on each change. */
export const backgroundTasks = (
  fake: FakeClaude | undefined,
  ...tasks: Readonly<{ ambient?: boolean }>[]
) =>
  fake?.emit({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: tasks.map((task, index) => ({
      task_id: `task-${index}`,
      task_type: "local_bash",
      description: "sleep",
      ...task,
    })),
  });
/** Claude reporting whether it is in a turn, its own ones included. */
export const sessionState = (fake: FakeClaude | undefined, state: string) =>
  fake?.emit({ type: "system", subtype: "session_state_changed", state });

export const flush = async (times = 5) => {
  for (let index = 0; index < times; index++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/** The host's file commands, for real on Node's file system, `~` being
 * `home`; the workspace resolves to /Users/me/.buzz. */
export function fsHost(home: string): NativeHost {
  const expand = (path: string) => path.replace(/^~(?=$|\/)/, home);
  const host: NativeHost = {
    managed: {
      install: () => Promise.reject(new Error("no downloads in tests")),
      current: async () => null,
      use: () => Promise.reject(new Error("no downloads in tests")),
      lock: () => Promise.reject(new Error("no locks in tests")),
    },
    platform: async () => ({ os: "macos", arch: "aarch64" }),
    privateFolder: async (name) => join(home, name),
    envPresent: async () => false,
    readFile: async (path, { cwd } = {}) =>
      new Uint8Array(readFileSync(resolve(expand(cwd ?? "~"), expand(path)))),
    readFilePage: async (path, start, end, verifiedPrefix) => {
      if (verifiedPrefix !== undefined) {
        const file = readFileSync(path);
        const hash = createHash("sha256").update(file.subarray(0, start));
        if (hash.copy().digest("hex") !== verifiedPrefix)
          throw new Error("Transcript prefix changed");
        const bytes = file.subarray(start, end);
        return {
          bytes,
          size: file.length,
          prefixSha256: hash
            .update(bytes.subarray(0, bytes.lastIndexOf(10) + 1))
            .digest("hex"),
        };
      }
      const fd = openSync(path, "r");
      try {
        const bytes = Buffer.alloc(end - start);
        const read = readSync(fd, bytes, 0, end - start, start);
        return {
          bytes: new Uint8Array(bytes.subarray(0, read)),
          size: fstatSync(fd).size,
        };
      } finally {
        closeSync(fd);
      }
    },
    stat: async (path) => {
      const { size, mtimeMs, ctimeMs, dev, ino } = statSync(path);
      return { size, mtimeMs, ctimeMs, fileId: `${dev}:${ino}` };
    },
    listFiles: async (dir, { suffix }) =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return { path, mtimeMs: statSync(path).mtimeMs };
        }),
    resolveDirectory: async (path, options) => {
      const full = expand(path);
      // Only the agent's workspace lies outside Claude's own folders.
      if (!full.startsWith(join(home, ".claude"))) return "/Users/me/.buzz";
      // As the app's host does, a missing directory is created unless the
      // caller says not to.
      if (options?.create === false) {
        if (!existsSync(full)) throw new Error(`Could not find ${path}`);
      } else mkdirSync(full, { recursive: true });
      return full;
    },
  };
  return host;
}

/** The plugin's typed host calls on `host`, each a mock tests can watch or
 * replace. */
export const nativeFor = (host: NativeHost) => {
  const native = claudeNative(host);
  return Object.fromEntries(
    Object.entries(native).map(([name, call]) => [name, vi.fn(call)]),
  ) as unknown as { [K in keyof ClaudeNative]: Mock<ClaudeNative[K]> };
};
export const manifestProcesses = (home: string) => nativeFor(fsHost(home));

/** `fsHost`, with its downloads, platform, review folder and header check
 * answered by `spawn`'s stand-ins for the steps they replaced; Buzz's copy
 * is always the version `spawn` reports. */
export function stepsHost(home: string, spawn: Spawn): NativeHost {
  const run = async (id: string, args: readonly string[] = []) => {
    let stdout = "";
    const process = await spawn(id, {
      args,
      onStdout: (data) => {
        stdout += data;
      },
    });
    const code = await process.exited;
    if (code !== 0) throw new Error(`${id} ended (${code ?? "stopped"}).`);
    return stdout.trim();
  };
  return {
    ...fsHost(home),
    managed: {
      install: async (_, { version, url, sha256 }) => {
        await run("install", [version, url.split("/").at(-2) ?? "", sha256]);
        return "installed";
      },
      current: async () => "current",
      use: async (_, version) => {
        await run("use", [version]);
        return { previous: null, pruned: [], skipped: [] };
      },
      lock: async () => async () => undefined,
    },
    platform: async () => {
      const [system, arch = ""] = (await run("platform")).split(" ");
      return {
        os: system === "Darwin" ? "macos" : (system ?? "").toLowerCase(),
        arch: arch === "arm64" ? "aarch64" : arch,
      };
    },
    privateFolder: () => run("review"),
    envPresent: async () => (await run("inherited-headers")) === "set",
  };
}
