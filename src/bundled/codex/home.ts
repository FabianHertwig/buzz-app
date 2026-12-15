/**
 * `codex.sh`'s home steps that only move files: adopting a thread, and on
 * Windows, where Buzz's home can't link to the shared files, keeping its
 * copies of them in step. Written against the host's planned write commands
 * (`HomeFiles`). Nothing here writes through a link; the host's writes refuse
 * one at a path or any folder above it. Copies in from the shared home read
 * through links there with `followFrom`, as `readFile` does.
 */

/** A file's size and modification time, through a link, or `null` when it is
 * missing. A folder at `path` is an error. */
export type HomeStat = Readonly<{ size: number; mtimeMs: number }> | null;

/** The host's planned file commands. Every write goes to a fresh temp file
 * beside `to`, then replaces it. */
export type HomeFiles = Readonly<{
  stat(path: string): Promise<HomeStat>;
  readFile(path: string): Promise<Uint8Array>;
  /** Writes `bytes` to `path`, replacing it whole. */
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  /** Copies `from` to `to`. `keepMtime` gives `to` the time of `from`;
   * `ensureTrailingNewline` ends an unfinished last line; `noClobber`
   * publishes only when `to` doesn't exist, returning `false` if it did;
   * `replaceLink` replaces a link at `to` without following it;
   * `followFrom` reads a link at `from` as the file it names; `unchanged`
   * replaces `to` only while it has that size and time, else returns `false`. */
  copyFile(
    from: string,
    to: string,
    options?: Readonly<{
      keepMtime?: boolean;
      noClobber?: boolean;
      ensureTrailingNewline?: boolean;
      replaceLink?: boolean;
      followFrom?: boolean;
      unchanged?: Readonly<{ size: number; mtimeMs: number }>;
    }>,
  ): Promise<boolean>;
  /** Removes a file; a missing one is not an error. */
  remove(path: string): Promise<void>;
  /** Deletes a private folder, or anything in one; a link goes, never what
   * it names. */
  deletePrivate(path: string): Promise<void>;
  /** Files under `dir`, at any depth, whose names end in `suffix`; links are
   * not followed. */
  listFiles(
    dir: string,
    options: Readonly<{ suffix: string }>,
  ): Promise<readonly Readonly<{ path: string }>[]>;
}>;

/** `base` and `parts`, joined with the separator `base` uses. */
export function join(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts].join(sep);
}

/**
 * Copies the thread Buzz saved in the shared home into Buzz's, as `adopt`
 * did. Never over a copy Buzz already continued, here or in another build.
 * Returns the copies made.
 */
export async function adoptThread(
  files: HomeFiles,
  home: string,
  shared: string,
  thread: string,
): Promise<string[]> {
  if (!/^[0-9A-Za-z-]+$/.test(thread)) throw new Error("Invalid thread");
  const sessions = join(shared, "sessions");
  const found = await files.listFiles(sessions, {
    suffix: `-${thread}.jsonl`,
  });
  const copies: string[] = [];
  for (const { path } of found) {
    const rest = path.slice(sessions.length + 1).split(/[\\/]/);
    // `sessions/YYYY/MM/DD/rollout-…-<thread>.jsonl`, as the glob matched.
    if (rest.length !== 4 || !rest[3]?.startsWith("rollout-")) continue;
    const copy = join(home, "sessions", ...rest);
    if (await files.stat(copy)) continue;
    const made = await files.copyFile(path, copy, {
      keepMtime: true,
      noClobber: true,
      ensureTrailingNewline: true,
    });
    if (made) copies.push(copy);
  }
  return copies;
}

const SYNCED = ".synced";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A sign-in's size and time, as `.synced` records them. */
type Seen = readonly [size: number, mtimeMs: number] | null;
const seen = (stat: HomeStat): Seen => stat && [stat.size, stat.mtimeMs];
const same = (stat: HomeStat, mark: unknown) =>
  stat === null
    ? mark === null
    : Array.isArray(mark) && mark[0] === stat.size && mark[1] === stat.mtimeMs;

/** Both sign-ins and whether each changed since the last sync. */
async function signIns(files: HomeFiles, home: string, shared: string) {
  const ours = await files.stat(join(home, "auth.json"));
  const theirs = await files.stat(join(shared, "auth.json"));
  let mark: { ours?: unknown; theirs?: unknown } = {};
  const path = join(home, SYNCED);
  if (await files.stat(path))
    try {
      mark = Object(JSON.parse(decoder.decode(await files.readFile(path))));
    } catch {}
  return {
    ours,
    theirs,
    oursChanged: !same(ours, mark.ours),
    theirsChanged: !same(theirs, mark.theirs),
  };
}

/** Whether either sign-in changed since the last sync; takes no lock. */
export async function signInChanged(
  files: HomeFiles,
  home: string,
  shared: string,
): Promise<boolean> {
  const { oursChanged, theirsChanged } = await signIns(files, home, shared);
  return oursChanged || theirsChanged;
}

/** The sign-in at `path`, with when Codex last refreshed it: `null` when
 * there is none, `undefined` when it isn't a JSON object, as a broken or
 * half-written file isn't. */
async function readSignIn(files: HomeFiles, path: string, stat: HomeStat) {
  if (!stat) return null;
  try {
    const json: unknown = JSON.parse(
      decoder.decode(await files.readFile(path)),
    );
    if (!json || typeof json !== "object" || Array.isArray(json))
      return undefined;
    const time = Date.parse(String(Reflect.get(json, "last_refresh")));
    return { refreshed: Number.isFinite(time) ? time : undefined };
  } catch {
    return undefined;
  }
}

/**
 * Windows only, under `codex-home.lock`: makes Buzz's `auth.json` and the
 * shared one agree, as Unix's link does, so a refreshed, single-use token is
 * never lost. `.synced` holds the size and time of each as the last sync left
 * them, so a change on either side shows whatever the clocks say.
 * - One side changed: it is copied to the other, unless the other changed
 *   meanwhile; then the next sync decides. A sign-out removes Buzz's copy.
 * - Both changed: the later `last_refresh` wins, else the later file time,
 *   else the one that exists.
 * A file that isn't a JSON object, such as an empty one, is never copied or
 * chosen.
 */
export async function syncSignIn(
  files: HomeFiles,
  home: string,
  shared: string,
): Promise<void> {
  const oursPath = join(home, "auth.json");
  const theirsPath = join(shared, "auth.json");
  const { ours, theirs, oursChanged, theirsChanged } = await signIns(
    files,
    home,
    shared,
  );
  if (!oursChanged && !theirsChanged) return;
  const mine = await readSignIn(files, oursPath, ours);
  const other = await readSignIn(files, theirsPath, theirs);
  // Only a sign-in that parses is copied; a missing shared one is a sign-out.
  const canHandBack = oursChanged && !!mine;
  const canTake =
    other !== undefined && (theirsChanged || (mine === null && other !== null));
  if (!canHandBack && !canTake) return;
  let handBack = canHandBack;
  if (canHandBack && canTake && mine && other && ours && theirs)
    handBack =
      mine.refreshed !== undefined &&
      other.refreshed !== undefined &&
      mine.refreshed !== other.refreshed
        ? mine.refreshed > other.refreshed
        : ours.mtimeMs > theirs.mtimeMs;
  const [from, to, before] = handBack
    ? [oursPath, theirsPath, theirs]
    : [theirsPath, oursPath, ours];
  // A refresh written since the check above is never overwritten: the copy
  // replaces `to` only while it is as it was.
  const guard = before
    ? { unchanged: { size: before.size, mtimeMs: before.mtimeMs } }
    : { noClobber: true };
  if (!other && !handBack) {
    if (!same(await files.stat(to), seen(before))) return;
    await files.remove(to);
  } else if (
    !(await files.copyFile(from, to, {
      keepMtime: true,
      ...(handBack ? { replaceLink: true } : { followFrom: true }),
      ...guard,
    }))
  )
    return;
  // A refresh written since the copy leaves them apart: the next sync
  // copies it.
  const after = await files.stat(oursPath);
  if (!same(after, seen(await files.stat(theirsPath)))) return;
  await files.writeFile(
    join(home, SYNCED),
    encoder.encode(JSON.stringify({ ours: seen(after), theirs: seen(after) })),
  );
}

/** Windows only: copies `config.toml` and `AGENTS.md` in when the shared copy
 * is newer, and removes Buzz's when it is gone, reading through a link there as Codex would. Buzz's copies are
 * never handed back. */
export async function syncSettings(
  files: HomeFiles,
  home: string,
  shared: string,
): Promise<void> {
  for (const name of ["config.toml", "AGENTS.md"]) {
    const from = join(shared, name);
    const source = await files.stat(from);
    const to = join(home, name);
    // Gone from the shared home, as a dangling link would be on Unix.
    if (!source) await files.remove(to);
    if (!source || source.size === 0) continue;
    const copy = await files.stat(to);
    if (copy && copy.mtimeMs >= source.mtimeMs) continue;
    await files.copyFile(from, to, { keepMtime: true, followFrom: true });
  }
}

const KEYRING =
  /^[ \t]*cli_auth_credentials_store[ \t]*=[ \t]*["']keyring["']/m;

/** Whether the shared settings keep sign-ins in the keyring. */
export async function usesKeyring(
  files: HomeFiles,
  shared: string,
): Promise<boolean> {
  const path = join(shared, "config.toml");
  if (!(await files.stat(path))) return false;
  return KEYRING.test(decoder.decode(await files.readFile(path)));
}

export type SignInHost = Readonly<{
  files: HomeFiles;
  /** Makes Buzz's private folder `name` beside its data. */
  privateFolder(name: string): Promise<string>;
  /** Makes the folder `path`, if needed. */
  makeFolder(path: string): Promise<string>;
  /** The names directly in the folder `dir`. */
  listEntries(dir: string): Promise<readonly string[]>;
  /** Takes `codex-home.lock`; resolves to its release. */
  lock(): Promise<() => Promise<void>>;
  /** Runs `codex login` with `CODEX_HOME` set to `home`; resolves whether it
   * signed in. */
  login(home: string): Promise<boolean>;
  /** The time now, in milliseconds. */
  now?: () => number;
}>;

/** The private folder Windows sign-ins are made in, each in its own folder
 * named `<start ms>-<random>`. */
const LOGIN_HOME = "codex-login";
/** A sign-in folder older than this is one a crashed sign-in left. */
const STALE_LOGIN_MS = 24 * 60 * 60 * 1000;

/**
 * Windows `login`. With the keyring, Codex signs in under Buzz's own home.
 * Otherwise `codex login` signs out the `auth.json` it finds first, so it
 * runs in a temporary home holding only the settings; a cancelled sign-in
 * leaves the shared one working. The browser sign-in holds no lock, so
 * Codex keeps running meanwhile; only moving a new sign-in into Buzz's home
 * and both phases of `syncSignIn` handing it to the shared one take
 * `codex-home.lock`.
 */
export async function signIn(
  host: SignInHost,
  home: string,
  shared: string,
): Promise<boolean> {
  const { files } = host;
  if (await usesKeyring(files, shared)) return host.login(home);
  const now = (host.now ?? Date.now)();
  const logins = await host.privateFolder(LOGIN_HOME);
  // What crashed sign-ins left goes first; a running one is newer.
  for (const name of await host.listEntries(logins)) {
    const started = Number(/^(\d+)-/.exec(name)?.[1]);
    if (!(now - started < STALE_LOGIN_MS))
      await files.deletePrivate(join(logins, name));
  }
  const id = Math.random().toString(36).slice(2, 10);
  // Kept as joined, so `deletePrivate` sees the private folder's own path.
  const temp = join(logins, `${now}-${id}`);
  await host.makeFolder(temp);
  try {
    const config = join(shared, "config.toml");
    if (await files.stat(config))
      await files.copyFile(config, join(temp, "config.toml"), {
        followFrom: true,
      });
    if (!(await host.login(temp))) return false;
    const made = join(temp, "auth.json");
    const stat = await files.stat(made);
    if (!stat || stat.size === 0) return false;
    const unlock = await host.lock();
    try {
      await files.copyFile(made, join(home, "auth.json"), { keepMtime: true });
      await syncSignIn(files, home, shared);
    } finally {
      await unlock();
    }
    return true;
  } finally {
    await files.deletePrivate(temp);
  }
}
