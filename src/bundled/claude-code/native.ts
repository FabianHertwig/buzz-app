// What the plugin asks of the computer, done by the host itself on every OS:
// no `bash`, `find`, `grep`, `dd` or `base64` has to be on it.
import type { Host } from "../../features/host/service";
import type { Spawn } from "./claude";
import { PROTECTED_CLAUDE_VERSION } from "./security";

/** The Buzz copy's folder; keeps protected agents' release. */
const USE = { keep: [PROTECTED_CLAUDE_VERSION], lock: ".lock" } as const;
const RELEASES = "https://downloads.claude.ai/claude-code-releases";
const MIB = 1 << 20;
/** The fields a session's first prompt gives where in Buzz it started. */
const STARTS =
  /Session scope: [a-z ]+|Channel: (?:[^\\]|\\[^n])*|Thread root: [0-9a-f]{64}|Agent: [0-9a-f]{64}(?:@[A-Za-z0-9._~%-]+)?|<\/?(?:thread|conversation)-context>/g;

export type NativeHost = Required<
  Pick<
    Host,
    | "managed"
    | "platform"
    | "privateFolder"
    | "envPresent"
    | "readFile"
    | "readFilePage"
    | "stat"
    | "listFiles"
    | "resolveDirectory"
  >
>;

/** What `uname -sm` printed, which the plugin's platform tables name. */
async function uname(host: NativeHost) {
  const { os, arch } = await host.platform();
  const system =
    { macos: "Darwin", linux: "Linux", windows: "Windows" }[os] ?? os;
  return `${system} ${os === "macos" && arch === "aarch64" ? "arm64" : arch}`;
}

/** The first line of `path` with a match, and its matches, as
 * `grep -m1 -o` found them; read forward from 64 KiB pages that double up to
 * 32 MiB, so an early match reads little of a long file. */
async function firstStart(host: NativeHost, path: string) {
  let rest = "";
  const decoder = new TextDecoder();
  for (let start = 0, page = 64 * 1024; ; page = Math.min(page * 2, 32 * MIB)) {
    const { bytes } = await host.readFilePage(path, start, start + page);
    start += bytes.length;
    const last = bytes.length < page;
    const lines = (rest + decoder.decode(bytes, { stream: !last })).split("\n");
    rest = last ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const found = line.match(STARTS);
      if (found) return found;
    }
    if (last) return [];
  }
}

/** `work`, given up on when `signal` aborts or, saying `late`, after `ms`; the host's call
 * itself runs on. */
export function until<T>(
  work: Promise<T>,
  signal?: AbortSignal,
  ms?: number,
  late = "Timed out",
) {
  return new Promise<T>((resolve, reject) => {
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      finish();
    };
    const stop = () => settle(() => reject(signal?.reason));
    const timer =
      ms === undefined
        ? undefined
        : setTimeout(() => settle(() => reject(new Error(late))), ms);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    work.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    );
  });
}
export const NOT_INSTALLED = "Claude is not installed";

/** Starts `claude` as Buzz's copy: the version `options.version` names, or
 * the one in use, read again once if another build pruned it as it started.
 * Without one, it throws {@link NOT_INSTALLED}. */
export const withClaude =
  (spawn: Spawn, host: NativeHost): Spawn =>
  async (id, options) => {
    if (id !== "claude") return spawn(id, options);
    for (let again = false; ; again = true) {
      const version =
        options?.version ?? (await host.managed.current("claude"));
      if (!version) throw new Error(NOT_INSTALLED);
      try {
        return await spawn(id, { ...options, version });
      } catch (error) {
        if (!String(error).includes("not-installed")) throw error;
        if (again || options?.version) throw new Error(NOT_INSTALLED);
      }
    }
  };

/** The plugin's typed calls on the host. Paths are under `cwd`, `~` by
 * default, as a process started there would find them. */
export function claudeNative(host: NativeHost) {
  const under = async (cwd: string, path: string) =>
    `${await host.resolveDirectory(cwd, { create: false })}/${path}`;
  return Object.freeze({
    /** Downloads `version` for `platform` unless it is already there. */
    install: (version: string, platform: string, sha256: string) =>
      host.managed.install("claude", {
        version,
        url: `${RELEASES}/${version}/${platform}/${platform.startsWith("win32") ? "claude.exe" : "claude"}`,
        sha256,
      }),
    /** Makes `version` the copy in use. */
    use: async (version: string) => {
      await host.managed.use("claude", version, USE);
    },
    /** A security review's own Claude folder, on a Mac only. */
    reviewHome: async () => {
      if ((await host.platform()).os !== "macos")
        throw new Error("Claude security reviews need macOS");
      return host.privateFolder("claude-code-review-home");
    },
    /** Whether `claude` would start with custom headers, for `envAgent`'s
     * list when named; never their value. */
    inheritedHeaders: (envAgent?: string) =>
      host.envPresent(
        "claude",
        "ANTHROPIC_CUSTOM_HEADERS",
        envAgent ? { envAgent } : {},
      ),
    /** The computer as `uname -sm` names it, which release tables use. */
    platform: () => uname(host),
    /** The absolute folder `cwd` names. */
    workspace: (cwd: string) => host.resolveDirectory(cwd),
    readFile: (path: string, cwd?: string) =>
      host.readFile(path, cwd ? { cwd } : {}),
    size: async (path: string, cwd: string) =>
      (await host.stat(await under(cwd, path))).size,
    /** Bytes `start` to `end` of `path`, fewer at its end. */
    readPage: async (path: string, cwd: string, start: number, end: number) =>
      (await host.readFilePage(await under(cwd, path), start, end)).bytes,
    readVerifiedPage: async (
      path: string,
      cwd: string,
      start: number,
      end: number,
      prefix: string,
    ) => host.readFilePage(await under(cwd, path), start, end, prefix),
    /** The `.jsonl` files under `cwd`, by path from it, with their
     * modification times; none for a folder not there yet, which this never
     * creates. */
    list: async (cwd: string): Promise<ReadonlyMap<string, number>> => {
      const folder = await host
        .resolveDirectory(cwd, { create: false })
        .catch((error: unknown) => {
          if (String(error).includes(`Could not find ${cwd}`)) return null;
          throw error;
        });
      if (folder === null) return new Map();
      const root = folder.replace(/[\\/]+$/, "");
      const files = await host.listFiles(folder, { suffix: ".jsonl" });
      return new Map(
        files.map((file) => [
          file.path.slice(root.length + 1).replaceAll("\\", "/"),
          file.mtimeMs,
        ]),
      );
    },
    /** Each of `paths` under `cwd` with the start fields of its first line
     * that has any, empty for none, or why it could not be read. */
    starts: async (cwd: string, paths: readonly string[]) => {
      const found = new Map<string, readonly string[]>();
      const failed = new Map<string, string>();
      // Resolved once a call, however many files it names.
      let folder: Promise<string> | undefined;
      for (const path of paths) {
        try {
          folder ??= host.resolveDirectory(cwd, { create: false });
          found.set(path, await firstStart(host, `${await folder}/${path}`));
        } catch (error) {
          failed.set(
            path,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      return { found, failed };
    },
  });
}
export type ClaudeNative = ReturnType<typeof claudeNative>;
