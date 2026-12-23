// Buzz's Codex home stays out of the user's Codex history. Real Codex
// app-server started through Buzz's launcher on a disposable home, synthetic
// sign-in and a loopback model; no external model or relay. macOS and Linux.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { build } from "rolldown";

const root = await realpath(
  await mkdtemp(join(tmpdir(), "buzz-codex-isolation-")),
);
const shared = join(root, "desktop");
const data = join(root, "data");
const isolated = join(data, "codex-home");
const servers = [];
const model = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    const item = {
      type: "message",
      id: "fixture-message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "Fixture completed.", annotations: [] },
      ],
    };
    const result = {
      id: "fixture-response",
      object: "response",
      created_at: 1,
      model: "fixture-model",
      status: "completed",
      output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of [
      {
        type: "response.created",
        response: { ...result, status: "in_progress", output: [] },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...item, status: "in_progress", content: [] },
      },
      {
        type: "response.content_part.added",
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
      {
        type: "response.output_text.delta",
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        delta: "Fixture completed.",
      },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: result },
    ])
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
});
try {
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  await mkdir(shared);
  await writeFile(
    join(shared, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "synthetic-isolation-fixture" }),
  );
  // Even an explicit shared SQLite path must be overridden in the private store.
  const configuration = `model = "gpt-5.3-codex"
sqlite_home = "${shared}"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
`;
  await writeFile(join(shared, "config.toml"), configuration);
  await build({
    input: {
      rpc: new URL("./rpc.ts", import.meta.url).pathname,
      launcher: new URL("./launcher.ts", import.meta.url).pathname,
    },
    output: { dir: root, entryFileNames: "[name].mjs", format: "esm" },
  });
  const { AppServer } = await import(join(root, "rpc.mjs"));
  const { CodexLauncher } = await import(join(root, "launcher.mjs"));
  const codex = execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
  const env = { ...process.env, HOME: root, CODEX_HOME: shared };
  let release = "0.1.0";
  /** A process the launcher starts, wrapped as the host wraps one. */
  const started = (child, options = {}) => {
    child.stdout.on("data", (bytes) => options.onStdout?.(String(bytes)));
    child.stderr.on("data", (bytes) => options.onStderr?.(String(bytes)));
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    return {
      write: (text) =>
        new Promise((resolve, reject) =>
          child.stdin.write(text, (error) =>
            error ? reject(error) : resolve(),
          ),
        ),
      end: async () => child.stdin.end(),
      kill: async () => child.kill("SIGKILL"),
      exited,
    };
  };
  const filesUnder = async (dir, suffix) =>
    (await readdir(dir, { recursive: true }).catch(() => []))
      .filter((name) => name.endsWith(suffix))
      .map((name) => ({ path: join(dir, name) }));
  // The host's file commands on the real disk, as Buzz's would run them.
  const launcher = new CodexLauncher({
    windows: false,
    spawn: async (id, options = {}) => {
      assert.equal(id, "codex");
      assert.equal(options.version, release);
      const childEnv = { ...env };
      for (const [name, value] of Object.entries(options.env ?? {}))
        if (value === null) delete childEnv[name];
        else childEnv[name] = value;
      return started(
        spawn(codex, options.args ?? [], { env: childEnv }),
        options,
      );
    },
    managed: {
      current: async () => release,
      lock: async () => async () => {},
    },
    privateFolder: async (name) => {
      await mkdir(join(data, name), { recursive: true, mode: 0o700 });
      return join(data, name);
    },
    envFolder: async () => shared,
    resolveDirectory: async (path, { create = true } = {}) => {
      if (create) await mkdir(path, { recursive: true });
      return realpath(path);
    },
    stat: async (path) => {
      const found = await stat(path).catch(() => {
        throw new Error(`${path}: No such file`);
      });
      if (!found.isFile()) throw new Error(`${path} is not a file`);
      return { size: found.size, mtimeMs: found.mtimeMs };
    },
    readFile: (path) => readFile(path),
    writeFile: async (path, bytes) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    },
    copyFile: async (from, to, options = {}) => {
      if (options.noClobber && (await lstat(to).catch(() => null)))
        return false;
      await mkdir(dirname(to), { recursive: true });
      let bytes = await readFile(from);
      if (options.ensureTrailingNewline && bytes.at(-1) !== 10)
        bytes = Buffer.concat([bytes, Buffer.from("\n")]);
      await writeFile(to, bytes);
      if (options.keepMtime) {
        const { atime, mtime } = await stat(from);
        await utimes(to, atime, mtime);
      }
      return true;
    },
    removeFile: (path) => unlink(path).catch(() => {}),
    deletePrivate: (path) => rm(path, { recursive: true, force: true }),
    link: (target, path) => symlink(target, path),
    readLink: (path) => readlink(path).catch(() => null),
    listFiles: (dir, { suffix }) => filesUnder(dir, suffix),
    listEntries: (dir) => readdir(dir),
  });
  // Buzz starts app-server through the launcher; desktop runs Codex on the
  // shared home.
  const open = async (desktop = false) => {
    const rpc = new AppServer();
    servers.push(rpc);
    await rpc.open(async (id, options = {}) => {
      assert.equal(id, "app-server");
      return desktop
        ? started(spawn(codex, ["app-server"], { env }), options)
        : launcher.spawn("app-server", options);
    });
    return rpc;
  };
  const adopt = (thread) => launcher.adopt(thread);
  const turn = async (rpc, id, text) => {
    let complete;
    const finished = new Promise((resolve) => {
      complete = resolve;
    });
    const off = rpc.onMessage((wire) => {
      if (wire.method === "turn/completed" && wire.params.threadId === id)
        complete(wire.params.turn);
    });
    try {
      await rpc.request("turn/start", {
        threadId: id,
        input: [{ type: "text", text, text_elements: [] }],
      });
      assert.equal((await finished).status, "completed");
    } finally {
      off();
    }
  };
  const create = async (rpc, text) => {
    const { thread } = await rpc.request("thread/start", {
      cwd: root,
      ephemeral: false,
      model: "fixture-model",
      modelProvider: "fixture",
    });
    await turn(rpc, thread.id, text);
    return thread.id;
  };
  const has = async (rpc, id) => {
    const { data } = await rpc.request("thread/list", {
      limit: 100,
      modelProviders: ["fixture"],
    });
    return data.some((thread) => thread.id === id);
  };
  const rollout = async (home, id) => {
    const sessions = join(home, "sessions");
    const [name] = (await readdir(sessions, { recursive: true })).filter(
      (name) => name.endsWith(`-${id}.jsonl`),
    );
    assert.ok(name, `no rollout for ${id} in ${home}`);
    return join(sessions, name);
  };
  const desktop = await open(true);
  const desktopId = await create(desktop, "Desktop fixture stays in desktop");
  await desktop.close();
  const beforeAuth = await readFile(join(shared, "auth.json"));
  const current = await open();
  assert.equal(
    (await current.request("account/read", { refreshToken: false })).account
      .type,
    "apiKey",
  );
  assert.equal(
    (await current.request("config/read", {})).config.sqlite_home,
    isolated,
  );
  const newId = await create(
    current,
    "Isolated fixture persists after restart",
  );
  await current.close();
  release = "0.2.0";
  const restarted = await open();
  assert.equal(
    (await restarted.request("thread/resume", { threadId: newId })).thread.id,
    newId,
  );
  assert.equal(await has(restarted, newId), true);
  assert.equal(await has(restarted, desktopId), false);
  // A conversation saved before Buzz had its own home is missing until the
  // runtime has the launcher adopt it, then continues from the copy.
  await assert.rejects(
    restarted.request("thread/resume", { threadId: desktopId }),
    { message: `no rollout found for thread id ${desktopId}` },
  );
  const original = await readFile(await rollout(shared, desktopId));
  await adopt(desktopId);
  assert.equal(
    (await restarted.request("thread/resume", { threadId: desktopId })).thread
      .id,
    desktopId,
  );
  await turn(restarted, desktopId, "Copied fixture continues in Buzz");
  assert.deepEqual(await readFile(await rollout(shared, desktopId)), original);
  assert.ok(
    (await readFile(await rollout(isolated, desktopId))).length >
      original.length,
  );
  await restarted.close();
  const reopened = await open(true);
  assert.equal(await has(reopened, desktopId), true);
  assert.equal(await has(reopened, newId), false);
  await reopened.close();
  assert.deepEqual(await readFile(join(shared, "auth.json")), beforeAuth);
  assert.equal(
    await readFile(join(shared, "config.toml"), "utf8"),
    configuration,
  );
  assert.ok(
    (await readdir(isolated)).some(
      (name) => name.startsWith("state_") && name.endsWith(".sqlite"),
    ),
  );
  console.log(
    "PASS: shared synthetic sign-in/config, private SQLite/history, restart/update resume, an older thread continued from a copy, and no new threads shared with desktop; local fixture model only; no external model or relay calls",
  );
} finally {
  await Promise.all(servers.map((rpc) => rpc.close()));
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  await rm(root, { recursive: true, force: true });
}
