import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
  HostProcess,
  HostProcessOptions,
} from "../../features/host/service";
import { fsHost } from "./claude-testing";
import {
  claudeNative,
  NOT_INSTALLED,
  type NativeHost,
  withClaude,
} from "./native";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true });
});

function disk(files: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "claude-native-"));
  homes.push(home);
  for (const [path, content] of Object.entries(files)) {
    const full = join(home, ".claude/projects/p", path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return home;
}

const started: HostProcess = Object.freeze({
  write: async () => undefined,
  end: async () => undefined,
  kill: async () => undefined,
  exited: Promise.resolve(0),
});

it("starts the version in use, and reads it again once when another build pruned it", async () => {
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    if (options?.version === "1.0.0") throw new Error("not-installed");
    return started;
  });
  const current = vi
    .fn()
    .mockResolvedValueOnce("1.0.0")
    .mockResolvedValue("1.0.1");
  const host = {
    ...fsHost(disk()),
    managed: { ...fsHost("").managed, current },
  } as NativeHost;
  await withClaude(spawn, host)("claude", { args: ["--version"] });
  expect(spawn.mock.calls.map(([, options]) => options?.version)).toEqual([
    "1.0.0",
    "1.0.1",
  ]);
});

it("says Claude is not installed when Buzz has no copy, or the one named is gone", async () => {
  const spawn = vi.fn(async () => {
    throw new Error("not-installed");
  });
  const host = fsHost(disk());
  await expect(withClaude(spawn, host)("claude")).rejects.toThrow(
    NOT_INSTALLED,
  );
  expect(spawn).not.toHaveBeenCalled();
  await expect(
    withClaude(spawn, host)("claude", { version: "2.0.0" }),
  ).rejects.toThrow(NOT_INSTALLED);
  expect(spawn).toHaveBeenCalledTimes(1);
  // `current` names a copy whose binary is gone, on both tries.
  const stale = {
    ...host,
    managed: { ...host.managed, current: async () => "1.0.0" },
  };
  await expect(withClaude(spawn, stale)("claude")).rejects.toThrow(
    NOT_INSTALLED,
  );
  expect(spawn).toHaveBeenCalledTimes(3);
});

it("resolves a project folder once however many files it reads", async () => {
  const host = fsHost(disk({ "a.jsonl": "{}\n", "b.jsonl": "{}\n" }));
  const resolveDirectory = vi.fn(host.resolveDirectory);
  const native = claudeNative({ ...host, resolveDirectory });
  const { found } = await native.starts("~/.claude/projects/p", [
    "a.jsonl",
    "b.jsonl",
  ]);
  expect(found.size).toBe(2);
  expect(resolveDirectory).toHaveBeenCalledTimes(1);
});

it("lists, finds the first prompt and pages a project", async () => {
  const prompt = String.raw`{"message":"Session scope: thread\nChannel: dev (#c)\nThread root: ${"a".repeat(64)}\n"}`;
  const home = disk({
    "s.jsonl": `{"type":"summary"}\n${prompt}\n`,
    "sub/agent.jsonl": "{}\n",
    "x.txt": "",
  });
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(join(home, ".claude/projects/p/sub/agent.jsonl"), old, old);
  const native = claudeNative(fsHost(home));
  const cwd = "~/.claude/projects/p";
  const listed = await native.list(cwd);
  expect([...listed.keys()].sort()).toEqual(["s.jsonl", "sub/agent.jsonl"]);
  expect(listed.get("sub/agent.jsonl")).toBeLessThan(
    listed.get("s.jsonl") ?? 0,
  );
  const { found, failed } = await native.starts(cwd, [
    "s.jsonl",
    "sub/agent.jsonl",
    "gone.jsonl",
  ]);
  expect(found).toEqual(
    new Map([
      [
        "s.jsonl",
        [
          "Session scope: thread",
          "Channel: dev (#c)",
          `Thread root: ${"a".repeat(64)}`,
        ],
      ],
      ["sub/agent.jsonl", []],
    ]),
  );
  expect([...failed.keys()]).toEqual(["gone.jsonl"]);
  const page = await native.readPage("s.jsonl", cwd, 0, 1 << 20);
  expect(new TextDecoder().decode(page)).toBe(
    `{"type":"summary"}\n${prompt}\n`,
  );
  expect(await native.size("s.jsonl", cwd)).toBe(page.length);
});

it("reads only the first page of a long session when its match is early, and finds one across pages", async () => {
  const prompt = String.raw`{"message":"Session scope: thread\n"}`;
  const filler = `${"x".repeat(100_000)}\n`;
  const home = disk({
    "early.jsonl": `${prompt}\n${filler.repeat(40)}`,
    "late.jsonl": `${filler.repeat(3)}${prompt}\n`,
  });
  const base = fsHost(home);
  const readFilePage = vi.fn(base.readFilePage);
  const native = claudeNative({ ...base, readFilePage });
  const cwd = "~/.claude/projects/p";
  expect((await native.starts(cwd, ["early.jsonl"])).found).toEqual(
    new Map([["early.jsonl", ["Session scope: thread"]]]),
  );
  expect(readFilePage.mock.calls.map(([, start, end]) => [start, end])).toEqual(
    [[0, 64 * 1024]],
  );
  readFilePage.mockClear();
  expect((await native.starts(cwd, ["late.jsonl"])).found).toEqual(
    new Map([["late.jsonl", ["Session scope: thread"]]]),
  );
  expect(readFilePage.mock.calls.length).toBeGreaterThan(1);
});

it("reports inherited headers only as the named agent would start", async () => {
  const envPresent = vi.fn(
    async (_process: string, _name: string, options?: { envAgent?: string }) =>
      options?.envAgent === "ada",
  );
  const native = claudeNative({ ...fsHost(disk()), envPresent } as NativeHost);
  expect(await native.inheritedHeaders("ada")).toBe(true);
  expect(await native.inheritedHeaders()).toBe(false);
  expect(envPresent).toHaveBeenCalledWith(
    "claude",
    "ANTHROPIC_CUSTOM_HEADERS",
    { envAgent: "ada" },
  );
});

it("lists nothing, without creating it, for a workspace with no project folder yet", async () => {
  const home = disk();
  const native = claudeNative(fsHost(home));
  expect((await native.list("~/.claude/projects/fresh")).size).toBe(0);
  expect(existsSync(join(home, ".claude/projects/fresh"))).toBe(false);
});

it("downloads the release named for the platform, and keeps protected agents' copy when switching", async () => {
  const install = vi.fn(async () => "installed" as const);
  const use = vi.fn(async () => ({ previous: null, pruned: [], skipped: [] }));
  const base = fsHost(disk());
  const native = claudeNative({
    ...base,
    managed: { ...base.managed, install, use },
  });
  await native.install("2.1.300", "win32-x64", "f".repeat(64));
  await native.use("2.1.300");
  expect(install).toHaveBeenCalledWith("claude", {
    version: "2.1.300",
    url: "https://downloads.claude.ai/claude-code-releases/2.1.300/win32-x64/claude.exe",
    sha256: "f".repeat(64),
  });
  expect(use).toHaveBeenCalledWith("claude", "2.1.300", {
    keep: ["2.1.305"],
    lock: ".lock",
  });
  expect(await native.platform()).toBe("Darwin arm64");
});
