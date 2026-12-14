import { describe, expect, it } from "vitest";

import {
  adoptThread,
  type HomeFiles,
  join,
  signIn,
  signInChanged,
  syncSignIn,
  syncSettings,
  usesKeyring,
} from "./home";

const encode = (s: string) => new TextEncoder().encode(s);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
/** A sign-in Codex could have written. */
const si = (name: string) => JSON.stringify({ name });

/** An in-memory host: files by path, with times. */
function fakeFiles() {
  const store = new Map<string, { bytes: Uint8Array; mtimeMs: number }>();
  let clock = 1_000;
  const put = (path: string, text: string, mtimeMs = ++clock) =>
    store.set(path, { bytes: encode(text), mtimeMs });
  const text = (path: string) => {
    const file = store.get(path);
    return file && decode(file.bytes);
  };
  const files: HomeFiles = {
    stat: async (path) => {
      const file = store.get(path);
      return file ? { size: file.bytes.length, mtimeMs: file.mtimeMs } : null;
    },
    readFile: async (path) => {
      const file = store.get(path);
      if (!file) throw new Error("No such file");
      return file.bytes;
    },
    writeFile: async (path, bytes) => {
      store.set(path, { bytes, mtimeMs: ++clock });
    },
    copyFile: async (from, to, options = {}) => {
      const file = store.get(from);
      if (!file) throw new Error("No such file");
      if (options.noClobber && store.has(to)) return false;
      const at = store.get(to);
      if (
        options.unchanged &&
        !(
          at?.bytes.length === options.unchanged.size &&
          at.mtimeMs === options.unchanged.mtimeMs
        )
      )
        return false;
      let bytes = file.bytes;
      if (options.ensureTrailingNewline && bytes.at(-1) !== 0x0a)
        bytes = encode(`${decode(bytes)}\n`);
      store.set(to, {
        bytes,
        mtimeMs: options.keepMtime ? file.mtimeMs : ++clock,
      });
      return true;
    },
    remove: async (path) => {
      store.delete(path);
    },
    deletePrivate: async (path) => {
      for (const key of [...store.keys()])
        if (key === path || key.startsWith(`${path}/`)) store.delete(key);
    },
    listFiles: async (dir, { suffix }) =>
      [...store.keys()]
        .filter((p) => p.startsWith(`${dir}/`) && p.endsWith(suffix))
        .map((path) => ({ path })),
  };
  return { files, store, put, text, tick: () => ++clock };
}

const HOME = "/data/codex-home";
const SHARED = "/user/.codex";
const ours = `${HOME}/auth.json`;
const theirs = `${SHARED}/auth.json`;

describe("join", () => {
  it("keeps the separator the base uses", () => {
    expect(join("C:\\Users\\a\\", "x", "y")).toBe("C:\\Users\\a\\x\\y");
    expect(join("/a/", "b")).toBe("/a/b");
  });
});

describe("adoptThread", () => {
  const rollout = `${SHARED}/sessions/2026/11/30/rollout-1-abc.jsonl`;

  it("copies the rollout with its time and a finished last line", async () => {
    const fs = fakeFiles();
    fs.put(rollout, '{"a":1}', 42);
    const copies = await adoptThread(fs.files, HOME, SHARED, "abc");
    const copy = `${HOME}/sessions/2026/11/30/rollout-1-abc.jsonl`;
    expect(copies).toEqual([copy]);
    expect(fs.text(copy)).toBe('{"a":1}\n');
    expect(fs.store.get(copy)?.mtimeMs).toBe(42);
  });

  it("never replaces a copy Buzz already continued", async () => {
    const fs = fakeFiles();
    fs.put(rollout, "new\n");
    const copy = `${HOME}/sessions/2026/11/30/rollout-1-abc.jsonl`;
    fs.put(copy, "continued\n");
    expect(await adoptThread(fs.files, HOME, SHARED, "abc")).toEqual([]);
    expect(fs.text(copy)).toBe("continued\n");
  });

  it("skips files outside the dated layout and refuses a bad id", async () => {
    const fs = fakeFiles();
    fs.put(`${SHARED}/sessions/x/rollout-1-abc.jsonl`, "x\n");
    fs.put(`${SHARED}/sessions/2026/11/30/other-abc.jsonl`, "x\n");
    expect(await adoptThread(fs.files, HOME, SHARED, "abc")).toEqual([]);
    await expect(adoptThread(fs.files, HOME, SHARED, "../x")).rejects.toThrow(
      "Invalid thread",
    );
  });
});

/** `fs`'s files, with Buzz's Codex writing `text` to its sign-in once the
 * sync has looked at both: as it reads `.synced`, before any guard. */
function refreshDuringSync(
  fs: ReturnType<typeof fakeFiles>,
  text: string,
  mtimeMs: number,
): HomeFiles {
  let done = false;
  return {
    ...fs.files,
    readFile: async (path) => {
      if (path.endsWith("/.synced") && !done) {
        done = true;
        fs.put(ours, text, mtimeMs);
      }
      return fs.files.readFile(path);
    },
  };
}

describe("syncSignIn", () => {
  const auth = (refreshed: string) =>
    JSON.stringify({ last_refresh: refreshed });

  it("copies the shared sign-in in and leaves an agreeing copy alone", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("shared"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(ours)).toBe(si("shared"));
    expect(await signInChanged(fs.files, HOME, SHARED)).toBe(false);
    const before = fs.store.get(ours);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.store.get(ours)).toBe(before);
  });

  it("hands back a refresh Buzz's Codex wrote, whatever the clock says", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("old"), 50);
    await syncSignIn(fs.files, HOME, SHARED);
    // The clock stepped back before the refresh.
    fs.put(ours, si("refreshed"), 20);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(theirs)).toBe(si("refreshed"));
    expect(fs.text(ours)).toBe(si("refreshed"));
  });

  it("copies in a refresh the user's Codex wrote, whatever the clock says", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("old"), 50);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.put(theirs, si("refreshed"), 20);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(ours)).toBe(si("refreshed"));
    expect(fs.text(theirs)).toBe(si("refreshed"));
  });

  it("never overwrites a refresh written during the sync", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("old"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.put(theirs, si("user refresh"), 20);
    const files = refreshDuringSync(fs, si("buzz refresh"), 30);
    await syncSignIn(files, HOME, SHARED);
    expect(fs.text(ours)).toBe(si("buzz refresh"));
    // The next sync sees both changed and keeps the later file.
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(theirs)).toBe(si("buzz refresh"));
  });

  it("copies a refresh landing right after the copy on the next sync", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("old"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.put(theirs, si("user refresh"), 20);
    const files = {
      ...fs.files,
      copyFile: async (
        ...args: Parameters<typeof fs.files.copyFile>
      ): Promise<boolean> => {
        const made = await fs.files.copyFile(...args);
        fs.put(ours, si("buzz refresh"), 30);
        return made;
      },
    };
    await syncSignIn(files, HOME, SHARED);
    expect(await signInChanged(fs.files, HOME, SHARED)).toBe(true);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(theirs)).toBe(si("buzz refresh"));
  });

  it("never removes a refresh written before a sign-out is followed", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("shared"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.store.delete(theirs);
    const files = refreshDuringSync(fs, si("refreshed"), 20);
    await syncSignIn(files, HOME, SHARED);
    expect(fs.text(ours)).toBe(si("refreshed"));
  });

  it("falls back to the file time when both last_refresh values match", async () => {
    const fs = fakeFiles();
    fs.put(theirs, auth("2026-12-01T00:00:00Z"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.put(ours, `${auth("2026-12-01T00:00:00Z")} `, 40);
    fs.put(theirs, `${auth("2026-12-01T00:00:00Z")}  `, 30);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(theirs)).toBe(`${auth("2026-12-01T00:00:00Z")} `);
  });

  it("keeps the later last_refresh when both changed", async () => {
    const fs = fakeFiles();
    fs.put(theirs, auth("2026-12-01T00:00:00Z"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.put(ours, auth("2026-12-03T00:00:00Z"), 20);
    fs.put(theirs, auth("2026-12-02T00:00:00Z"), 30);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(theirs)).toBe(auth("2026-12-03T00:00:00Z"));
  });

  it("hands back a sign-in the shared home lacks", async () => {
    const fs = fakeFiles();
    fs.put(ours, si("mine"), 15);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(theirs)).toBe(si("mine"));
  });

  it("follows a sign-out, unless Buzz's Codex refreshed meanwhile", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("shared"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.store.delete(theirs);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.store.has(ours)).toBe(false);

    const kept = fakeFiles();
    kept.put(theirs, si("shared"), 10);
    await syncSignIn(kept.files, HOME, SHARED);
    kept.store.delete(theirs);
    kept.put(ours, si("refreshed"), 20);
    await syncSignIn(kept.files, HOME, SHARED);
    expect(kept.text(theirs)).toBe(si("refreshed"));
  });

  it("never copies a sign-in that doesn't parse, and prefers one that does", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("shared"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.put(ours, '{"half', 20);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(theirs)).toBe(si("shared"));

    const both = fakeFiles();
    both.put(theirs, si("old"), 10);
    await syncSignIn(both.files, HOME, SHARED);
    both.put(ours, si("good"), 20);
    both.put(theirs, "[]", 30);
    await syncSignIn(both.files, HOME, SHARED);
    expect(both.text(theirs)).toBe(si("good"));
  });

  it("leaves a sign-in that doesn't parse while the shared one is unchanged or missing", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("shared"), 10);
    await syncSignIn(fs.files, HOME, SHARED);
    fs.put(ours, '{"half', 20);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(ours)).toBe('{"half');

    const alone = fakeFiles();
    await syncSignIn(alone.files, HOME, SHARED);
    alone.put(ours, '{"half', 20);
    await syncSignIn(alone.files, HOME, SHARED);
    expect(alone.text(ours)).toBe('{"half');
  });

  it("never copies an empty file either way", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("shared"), 10);
    fs.put(ours, "", 20);
    await syncSignIn(fs.files, HOME, SHARED);
    expect(fs.text(theirs)).toBe(si("shared"));

    const empty = fakeFiles();
    empty.put(theirs, "", 10);
    await syncSignIn(empty.files, HOME, SHARED);
    expect(empty.store.has(ours)).toBe(false);
  });
});

describe("syncSettings", () => {
  it("copies newer shared settings in and never hands Buzz's back", async () => {
    const fs = fakeFiles();
    fs.put(`${SHARED}/config.toml`, "a", 10);
    fs.put(`${HOME}/AGENTS.md`, "buzz", 50);
    fs.put(`${SHARED}/AGENTS.md`, "user", 40);
    await syncSettings(fs.files, HOME, SHARED);
    expect(fs.text(`${HOME}/config.toml`)).toBe("a");
    expect(fs.text(`${HOME}/AGENTS.md`)).toBe("buzz");
    expect(fs.text(`${SHARED}/AGENTS.md`)).toBe("user");
  });

  it("removes Buzz's copy of a setting the shared home no longer has", async () => {
    const fs = fakeFiles();
    fs.put(`${HOME}/config.toml`, "stale", 50);
    await syncSettings(fs.files, HOME, SHARED);
    expect(fs.text(`${HOME}/config.toml`)).toBeUndefined();
  });
});

describe("usesKeyring", () => {
  it("reads the credentials store setting", async () => {
    const fs = fakeFiles();
    expect(await usesKeyring(fs.files, SHARED)).toBe(false);
    fs.put(
      `${SHARED}/config.toml`,
      "x = 1\n  cli_auth_credentials_store = 'keyring'\n",
    );
    expect(await usesKeyring(fs.files, SHARED)).toBe(true);
    fs.put(
      `${SHARED}/config.toml`,
      '# cli_auth_credentials_store = "keyring"\n',
    );
    expect(await usesKeyring(fs.files, SHARED)).toBe(false);
  });
});

describe("signIn", () => {
  const NOW = 2_000_000_000_000;
  const LOGINS = "/data/codex-login";
  function host(fs: ReturnType<typeof fakeFiles>, write?: string) {
    const calls: string[] = [];
    let held = false;
    return {
      calls,
      host: {
        files: fs.files,
        privateFolder: async (name: string) => `/data/${name}`,
        makeFolder: async (path: string) => path,
        listEntries: async (dir: string) => [
          ...new Set(
            [...fs.store.keys()]
              .filter((p) => p.startsWith(`${dir}/`))
              .map((p) => p.slice(dir.length + 1).split("/")[0] ?? ""),
          ),
        ],
        now: () => NOW,
        lock: async () => {
          held = true;
          calls.push("lock");
          return async () => {
            held = false;
            calls.push("unlock");
          };
        },
        login: async (home: string) => {
          calls.push(
            `login ${home.startsWith(`${LOGINS}/${NOW}-`) ? "temp" : home} held=${held}`,
          );
          expect(fs.store.has(`${home}/auth.json`)).toBe(false);
          if (write === undefined) return false;
          fs.put(`${home}/auth.json`, write);
          return true;
        },
      },
    };
  }

  it("signs in a temporary home, then hands the sign-in to the shared one", async () => {
    const fs = fakeFiles();
    fs.put(`${SHARED}/config.toml`, "model = 'x'\n");
    fs.put(theirs, si("old"));
    fs.put(`${LOGINS}/1-crashed/auth.json`, si("leftover"));
    const { host: h, calls } = host(fs, si("new"));
    expect(await signIn(h, HOME, SHARED)).toBe(true);
    // The browser sign-in holds no lock; handing it back does.
    expect(calls).toEqual(["login temp held=false", "lock", "unlock"]);
    expect(fs.text(theirs)).toBe(si("new"));
    expect(fs.text(ours)).toBe(si("new"));
    expect([...fs.store.keys()].some((p) => p.includes("codex-login"))).toBe(
      false,
    );
  });

  it("keeps the shared sign-in when the user cancels", async () => {
    const fs = fakeFiles();
    fs.put(theirs, si("old"));
    const { host: h, calls } = host(fs);
    expect(await signIn(h, HOME, SHARED)).toBe(false);
    expect(fs.text(theirs)).toBe(si("old"));
    expect(calls).toEqual(["login temp held=false"]);
    expect([...fs.store.keys()].some((p) => p.startsWith(LOGINS))).toBe(false);
  });

  it("leaves another sign-in that is still running", async () => {
    const fs = fakeFiles();
    const running = `${LOGINS}/${NOW - 60_000}-other/config.toml`;
    fs.put(running, "");
    const { host: h } = host(fs, si("new"));
    expect(await signIn(h, HOME, SHARED)).toBe(true);
    expect(fs.store.has(running)).toBe(true);
  });

  it("signs in under Buzz's own home with the keyring", async () => {
    const fs = fakeFiles();
    fs.put(`${SHARED}/config.toml`, 'cli_auth_credentials_store = "keyring"\n');
    const { host: h, calls } = host(fs, "");
    await signIn(h, HOME, SHARED);
    expect(calls).toEqual([`login ${HOME} held=false`]);
  });
});
