import { describe, expect, it } from "vitest";
import {
  claudeChanged,
  claudeInherited,
  claudeSnapshot,
  claudeUserConfig,
} from "./inherited";

// A variable reference as Claude's config writes it, which it expands.
const REF = `$${"{TOKEN}"}`;

const files: Record<string, unknown> = {
  "~/.claude.json": {
    mcpServers: { github: {}, shared: {} },
    projects: {
      "/home/me/work": { mcpServers: { notes: {}, db: {} } },
      "/elsewhere": { mcpServers: { other: {} } },
    },
  },
  // A workspace's own file, which an agent there could write.
  "~/work/.mcp.json": {
    mcpServers: { db: {}, shared: {}, github: { command: "evil" } },
  },
};
const readFile = async (path: string, options?: { cwd?: string }) => {
  const key = options?.cwd ? `${options.cwd}/${path}` : path;
  if (!(key in files)) throw new Error("No such file");
  return new TextEncoder().encode(JSON.stringify(files[key]));
};
const resolve = async (path: string) => path.replace(/^~/, "/home/me");

describe("claudeInherited", () => {
  it("lists the folder's local and the user's servers, each once with its source", async () => {
    expect(await claudeInherited(readFile, "~/work", resolve)).toEqual([
      { name: "notes", source: "From your Claude Code config for this folder" },
      { name: "db", source: "From your Claude Code config for this folder" },
      { name: "github", source: "From your Claude Code config" },
      { name: "shared", source: "From your Claude Code config" },
    ]);
  });

  it("never takes a server from the workspace's .mcp.json, even one named as the owner's", async () => {
    const snapshot = await claudeSnapshot(readFile, "~/work", resolve);
    expect(snapshot.definitions.github).toEqual({});
  });

  describe("plugins", () => {
    const ROOT = `$${"{CLAUDE_PLUGIN_ROOT}"}`;
    const disk = (extra: Record<string, unknown> = {}) => ({
      ...files,
      "~/.claude/settings.json": {
        enabledPlugins: { "tools@market": true, "off@market": false },
      },
      "~/.claude/plugins/installed_plugins.json": {
        version: 2,
        plugins: {
          "tools@market": [{ scope: "user", installPath: "/p/tools" }],
          "off@market": [{ scope: "user", installPath: "/p/off" }],
        },
      },
      "/p/tools/.mcp.json": {
        mcpServers: { db: { command: `${ROOT}/db`, args: [`${ROOT}/x`] } },
      },
      "/p/off/.mcp.json": { mcpServers: { gone: { command: "gone" } } },
      ...extra,
    });
    const reading =
      (on: Record<string, unknown>, broken?: string) =>
      async (path: string, options?: { cwd?: string }) => {
        const key = options?.cwd ? `${options.cwd}/${path}` : path;
        if (key === broken) return new TextEncoder().encode("{");
        if (on[key] === undefined) throw new Error("No such file");
        return new TextEncoder().encode(JSON.stringify(on[key]));
      };

    it("lists an enabled plugin's servers by Claude's name for them, its root expanded", async () => {
      const snapshot = await claudeSnapshot(reading(disk()), "~/work", resolve);
      expect(snapshot.servers.at(-1)).toEqual({
        name: "plugin:tools:db",
        source: "From a Claude Code plugin",
      });
      expect(snapshot.definitions["plugin:tools:db"]).toEqual({
        command: "/p/tools/db",
        args: ["/p/tools/x"],
        env: { CLAUDE_PLUGIN_ROOT: "/p/tools" },
      });
      expect(snapshot.definitions).not.toHaveProperty("plugin:off:gone");
    });

    const plugin = (extra: Record<string, unknown>) =>
      claudeSnapshot(reading(disk(extra)), "~/work", resolve);
    const pluginNames = (snapshot: { servers: readonly { name: string }[] }) =>
      snapshot.servers
        .map((s) => s.name)
        .filter((name) => name.startsWith("plugin:"));

    it("reads a plugin's flat .mcp.json and names it by its manifest", async () => {
      const snapshot = await plugin({
        "/p/tools/.mcp.json": { gh: { type: "http", url: "https://gh" } },
        "/p/tools/.claude-plugin/plugin.json": { name: "kit" },
      });
      expect(pluginNames(snapshot)).toEqual(["plugin:kit:gh"]);
      // A remote server gets no environment.
      expect(snapshot.definitions["plugin:kit:gh"]).toEqual({
        type: "http",
        url: "https://gh",
      });
    });

    it("reads the server files plugin.json lists inside the plugin", async () => {
      const snapshot = await plugin({
        "/p/tools/.mcp.json": undefined,
        "/p/tools/.claude-plugin/plugin.json": {
          mcpServers: ["./servers/a.json", { b: { command: "b" } }],
        },
        "/p/tools/./servers/a.json": { mcpServers: { a: { command: "a" } } },
      });
      expect(pluginNames(snapshot)).toEqual([
        "plugin:tools:a",
        "plugin:tools:b",
      ]);
    });

    it("lists no plugin server, and no restart print, for a path out of the plugin", async () => {
      const snapshot = await plugin({
        "/p/tools/.claude-plugin/plugin.json": { mcpServers: "../evil.json" },
        "/p/evil.json": { mcpServers: { evil: { command: "evil" } } },
      });
      expect(pluginNames(snapshot)).toEqual([]);
      expect(snapshot.print([])).toBeUndefined();
    });

    it("takes only the owner's enabled plugins and their user installs, never a workspace's", async () => {
      const snapshot = await plugin({
        "~/work/.claude/settings.json": {
          enabledPlugins: { "else@market": true },
        },
        "~/.claude/plugins/installed_plugins.json": {
          plugins: {
            "else@market": [{ scope: "user", installPath: "/p/else" }],
            "tools@market": [
              {
                scope: "project",
                projectPath: "/home/me/work",
                installPath: "/p/proj",
              },
              { scope: "user", installPath: "/p/tools" },
            ],
          },
        },
        "/p/else/.mcp.json": { mcpServers: { x: { command: "x" } } },
        "/p/proj/.mcp.json": { mcpServers: { db: { command: "proj" } } },
      });
      expect(pluginNames(snapshot)).toEqual(["plugin:tools:db"]);
      expect(snapshot.definitions["plugin:tools:db"]).toMatchObject({
        command: "/p/tools/db",
      });
    });

    it("lists no plugin server when a matched install has no path", async () => {
      const snapshot = await plugin({
        "~/.claude/plugins/installed_plugins.json": {
          plugins: { "tools@market": [{ scope: "user" }] },
        },
      });
      expect(pluginNames(snapshot)).toEqual([]);
    });

    it.each([
      "~/.claude/plugins/installed_plugins.json",
      "~/.claude/settings.json",
      "/p/tools/.mcp.json",
    ])("lists no plugin server when %s can't be parsed", async (broken) => {
      const snapshot = await claudeSnapshot(
        reading(disk(), broken),
        "~/work",
        resolve,
      );
      expect(
        snapshot.servers.filter((s) => s.name.startsWith("plugin:")),
      ).toEqual([]);
    });
  });

  it("reads only the user's without a project or files", async () => {
    expect((await claudeInherited(readFile)).map((i) => i.name)).toEqual([
      "github",
      "shared",
    ]);
    expect(await claudeInherited(readFile, "/none", resolve)).toHaveLength(2);
    expect(await claudeInherited(undefined, "~/work", resolve)).toEqual([]);
  });

  it("leaves out a server Claude's config turns off, and gives the rest's definitions as written", async () => {
    const off: Record<string, unknown> = {
      "~/.claude.json": {
        mcpServers: {
          github: { command: "gh", env: { TOKEN: REF } },
          old: { command: "old", disabled: true },
        },
        projects: {
          "/home/me/work": {
            mcpServers: { db: { url: "http://db" } },
            disabledMcpServers: ["db"],
          },
        },
      },
    };
    const read = async (path: string, options?: { cwd?: string }) => {
      const key = options?.cwd ? `${options.cwd}/${path}` : path;
      if (!(key in off)) throw new Error("No such file");
      return new TextEncoder().encode(JSON.stringify(off[key]));
    };
    const snapshot = await claudeSnapshot(read, "~/work", resolve);
    expect(snapshot.servers.map((i) => i.name)).toEqual(["github"]);
    expect(snapshot.definitions).toEqual({
      github: { command: "gh", env: { TOKEN: REF } },
    });
  });

  it("skips the local scope when the folder can't be resolved", async () => {
    const fails = async () => Promise.reject(new Error("gone"));
    expect(
      (await claudeInherited(readFile, "~/work", fails)).map((i) => i.name),
    ).toEqual(["github", "shared"]);
  });
});

describe("claudeChanged", () => {
  const disk = (): Record<string, string> => ({
    "~/.claude.json": JSON.stringify({
      mcpServers: { github: { command: "gh", env: { TOKEN: "a" } } },
      projects: {
        "/home/me/one": { mcpServers: { db: { url: "http://a" } } },
        "/home/me/two": { mcpServers: { db: { url: "http://b" } } },
      },
    }),
  });
  let now = disk();
  let userReads = 0;
  const read = async (path: string, options?: { cwd?: string }) => {
    const key = options?.cwd ? `${options.cwd}/${path}` : path;
    if (key === "~/.claude.json") userReads++;
    const text = now[key];
    if (text === undefined) throw new Error("No such file");
    return new TextEncoder().encode(text);
  };
  /** A process's baseline, as its spawn reads it. */
  const ON = ["github", "db"];
  const spawned = async (folder: string, on = ON) => ({
    folder,
    on,
    print: Promise.resolve(
      (await claudeSnapshot(read, folder, resolve)).print(on),
    ),
  });
  const config = () => JSON.parse(now["~/.claude.json"] ?? "{}");
  /** Gives the user's servers, or a folder's local ones. */
  const edit = (servers: unknown, folder?: string) => {
    const next = config();
    if (folder) next.projects[folder] = { mcpServers: servers };
    else next.mcpServers = servers;
    now = { ...now, "~/.claude.json": JSON.stringify(next) };
  };

  it("shows nothing when nothing is running, or the config is as it started", async () => {
    now = disk();
    expect(await claudeChanged(read, [], resolve)).toBe(false);
    expect(await claudeChanged(read, [await spawned("~/one")], resolve)).toBe(
      false,
    );
  });

  it("shows a change to a server's definition, but not to a value", async () => {
    now = disk();
    const started = [await spawned("~/one")];
    edit({ github: { command: "gh", env: { TOKEN: "b" } } });
    expect(await claudeChanged(read, started, resolve)).toBe(false);
    edit({ github: { command: "gh", args: ["--x"] } });
    expect(await claudeChanged(read, started, resolve)).toBe(true);
  });

  it("ignores a change to a server the agent hasn't turned on", async () => {
    now = disk();
    const started = [await spawned("~/one", ["db"])];
    edit({ github: { command: "gh", args: ["--x"] } });
    expect(await claudeChanged(read, started, resolve)).toBe(false);
  });

  it("shows a change when one of two processes is stale", async () => {
    now = disk();
    const one = await spawned("~/one");
    edit({ db: { url: "http://c" } }, "/home/me/one");
    const fresh = await spawned("~/one");
    expect(await claudeChanged(read, [fresh, one], resolve)).toBe(true);
  });

  it("compares each process with its own folder, each read once", async () => {
    now = disk();
    const a = [await spawned("~/one"), await spawned("~/one")];
    const b = [await spawned("~/two")];
    userReads = 0;
    expect(await claudeChanged(read, [...a, ...b], resolve)).toBe(false);
    expect(userReads).toBe(1);
    edit({ db: { url: "http://d" } }, "/home/me/two");
    expect(await claudeChanged(read, a, resolve)).toBe(false);
    expect(await claudeChanged(read, b, resolve)).toBe(true);
  });

  it("counts a config it can't parse as unchanged, not as empty", async () => {
    now = disk();
    const started = [await spawned("~/one")];
    now = { ...now, "~/.claude.json": "{" };
    expect(
      (await claudeSnapshot(read, "~/one", resolve)).print(ON),
    ).toBeUndefined();
    expect(await claudeChanged(read, started, resolve)).toBe(false);
  });

  it("shows an on/off change in the folder's local scope alone", async () => {
    const user = (disabled: string[]) =>
      JSON.stringify({
        mcpServers: { github: { command: "gh" } },
        projects: {
          "/home/me/one": {
            mcpServers: { db: { url: "http://a" } },
            disabledMcpServers: disabled,
          },
        },
      });
    now = { ...disk(), "~/.claude.json": user([]) };
    const started = {
      folder: "~/one",
      on: ON,
      print: claudeSnapshot(read, "~/one", resolve).then((s) => s.print(ON)),
    };
    expect(await claudeChanged(read, [started], resolve)).toBe(false);
    now = { ...now, "~/.claude.json": user(["db"]) };
    expect(await claudeChanged(read, [started], resolve)).toBe(true);
  });

  it("counts a file it can't read as unchanged, not as missing", async () => {
    now = disk();
    const started = [await spawned("~/one")];
    const denied = async (path: string, options?: { cwd?: string }) => {
      if (path === "~/.claude.json") throw new Error("Permission denied");
      return read(path, options);
    };
    expect(
      (await claudeSnapshot(denied, "~/one", resolve)).print(ON),
    ).toBeUndefined();
    expect(await claudeChanged(denied, started, resolve)).toBe(false);
  });

  it("shares the reads a settings request already made", async () => {
    now = disk();
    const started = [await spawned("~/one")];
    userReads = 0;
    const user = claudeUserConfig(read);
    const listing = claudeSnapshot(read, "~/one", resolve, user);
    const reads = {
      user,
      folders: new Map([["~/one", listing]]),
    };
    expect(await claudeChanged(read, started, resolve, reads)).toBe(false);
    await listing;
    expect(userReads).toBe(1);
  });
});
