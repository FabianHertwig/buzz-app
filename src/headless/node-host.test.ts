// @vitest-environment node
import {
  mkdir,
  mkdtemp,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { codexLauncher } from "../bundled/codex/launcher";
import {
  nodeFileWrites,
  nodeHost,
  serveMcp,
  spawn,
  signedIn,
  spawnEnv,
  startTool,
  toolEnv,
} from "./node-host";

it("test_serve_mcp_answers_only_its_token", async () => {
  const server = await serveMcp(async (message) => ({
    echo: message,
  }));
  const post = (headers: Record<string, string>) =>
    fetch(server.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: 1 }),
    });
  const auth = Object.fromEntries(
    server.headers.map(({ name, value }) => [name, value]),
  );
  expect((await post({})).status).toBe(401);
  const answer = await post(auth);
  expect(await answer.json()).toEqual({ echo: { id: 1 } });
  await server.close();
});

it("test_spawn_refuses_an_undeclared_process", async () => {
  await expect(spawn("read-protected")).rejects.toThrow(
    "No process read-protected here",
  );
});

it("test_codex_home_links_to_the_operators_codex_home", async () => {
  const root = await mkdtemp(join(tmpdir(), "node-host-"));
  const shared = join(root, "codex");
  await mkdir(shared);
  await writeFile(join(shared, "config.toml"), "");
  process.env.CODEX_HOME = shared;
  try {
    const launcher = codexLauncher(nodeHost(root), nodeFileWrites);
    const prepared = await launcher?.prepare();
    expect(prepared?.shared).toBe(await realpath(shared));
    expect(await readlink(join(prepared?.home ?? "", "config.toml"))).toBe(
      join(await realpath(shared), "config.toml"),
    );
  } finally {
    delete process.env.CODEX_HOME;
  }
});

it("test_each_tool_gets_only_its_own_variables", () => {
  const from = {
    PATH: "/bin",
    HTTPS_PROXY: "http://proxy",
    OPENAI_API_KEY: "openai",
    ANTHROPIC_API_KEY: "anthropic",
    BUZZ_AGENT_SECRET: "never",
  };
  expect(toolEnv("codex", from)).toEqual({
    PATH: "/bin",
    HTTPS_PROXY: "http://proxy",
    OPENAI_API_KEY: "openai",
  });
  expect(toolEnv("claude", from)).toMatchObject({
    ANTHROPIC_API_KEY: "anthropic",
    DISABLE_AUTOUPDATER: "1",
  });
  expect(toolEnv("claude", from)).not.toHaveProperty("OPENAI_API_KEY");
  expect(
    toolEnv("claude", { AWS_REGION: "us-east-1", CLOUD_ML_REGION: "us" }),
  ).toMatchObject({ AWS_REGION: "us-east-1", CLOUD_ML_REGION: "us" });
  expect(toolEnv("goose", from)).not.toHaveProperty("BUZZ_AGENT_SECRET");
});

const node = (script: string) => [process.execPath, "-e", script];
const LIMITS = { maxLine: 1000, idleMs: 300 };
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

it("test_a_line_over_the_cap_stops_the_tool_even_when_it_ends", async () => {
  const heard: string[] = [];
  const tool = await startTool(
    "cap",
    node(
      "process.stdout.write('x'.repeat(5000) + '\\n'); setInterval(() => {}, 1000)",
    ),
    process.env,
    { onStdout: (data) => heard.push(data) },
    LIMITS,
  );
  expect(await tool.exited).toBeNull();
  expect(heard.join("")).not.toContain("x".repeat(5000));
});

it("test_a_quiet_open_turn_stops_the_tool_but_an_idle_one_does_not", async () => {
  const echo = node(
    "process.stdin.on('data', () => process.stdout.write(JSON.stringify({ type: 'system' }) + '\\n'))",
  );
  const idle = await startTool("idle", echo, process.env, {}, LIMITS);
  await wait(600);
  expect(
    await Promise.race([idle.exited, wait(10).then(() => "running")]),
  ).toBe("running");
  await idle.kill();
  const stalled = await startTool("stalled", echo, process.env, {}, LIMITS);
  await stalled.write(`${JSON.stringify({ type: "user" })}\n`);
  expect(await stalled.exited).toBeNull();
});

it("test_kill_stops_the_tools_children_too", async () => {
  let out = "";
  const tool = await startTool(
    "group",
    ["sh", "-c", "sleep 30 & echo $!; wait"],
    process.env,
    { onStdout: (data) => (out += data) },
    LIMITS,
  );
  while (!out.includes("\n")) await wait(10);
  const child = Number(out.trim());
  await tool.kill();
  await wait(50);
  expect(() => process.kill(child, 0)).toThrow();
});

it("test_crashes_of_a_working_tool_trip_the_breaker_but_probes_do_not", async () => {
  const fail = node("process.stdin.once('data', () => process.exit(1))");
  for (let probe = 0; probe < 6; probe++)
    await (
      await startTool("probe", node("process.exit(1)"), process.env, {}, LIMITS)
    ).exited;
  for (let crash = 0; crash < 5; crash++) {
    const tool = await startTool("crashy", fail, process.env, {}, LIMITS);
    await tool.write("go\n");
    await tool.exited;
  }
  await expect(
    startTool("crashy", fail, process.env, {}, LIMITS),
  ).rejects.toThrow("crashed 5 times");
  const probed = await startTool("probe", fail, process.env, {}, LIMITS);
  await probed.kill();
});

it("test_a_steered_claude_turn_or_a_refused_codex_start_closes", async () => {
  const { Turns } = await import("./node-host");
  const turns = new Turns();
  turns.sent('{"type":"user"}');
  turns.sent('{"type":"user"}');
  turns.heard('{"type":"result"}');
  turns.sent('{"id":7,"method":"turn/start"}');
  turns.heard('{"id":7,"error":{"message":"busy"}}');
  expect(turns.open).toBe(false);
});

it("test_goose_keeps_the_operators_provider_unless_settings_name_one", () => {
  const from = {
    GOOSE_PROVIDER: "anthropic",
    GOOSE_MODEL: "claude",
    BUZZ_PRIVATE_KEY: "secret",
  };
  const unset = {
    GOOSE_PROVIDER: null,
    GOOSE_MODEL: null,
    BUZZ_PRIVATE_KEY: null,
  };
  expect(spawnEnv("goose", { env: unset }, from)).toMatchObject({
    GOOSE_PROVIDER: "anthropic",
    GOOSE_MODEL: "claude",
  });
  expect(
    spawnEnv("goose", { env: unset }, from).BUZZ_PRIVATE_KEY,
  ).toBeUndefined();
  expect(
    spawnEnv("goose", { env: { GOOSE_PROVIDER: "openai" } }, from),
  ).toMatchObject({ GOOSE_PROVIDER: "openai" });
  expect(
    spawnEnv(
      "codex",
      { env: { OPENAI_API_KEY: null } },
      { OPENAI_API_KEY: "k" },
    ).OPENAI_API_KEY,
  ).toBeUndefined();
});

it("test_goose_signs_in_with_its_config_or_a_provider_and_credential", async () => {
  const root = await mkdtemp(join(tmpdir(), "goose-"));
  const empty = { HOME: root, XDG_CONFIG_HOME: join(root, "xdg") };
  expect(signedIn("goose", { ...empty, GOOSE_PATH_ROOT: root })).toBe(false);
  await mkdir(join(root, "config"));
  await writeFile(
    join(root, "config", "config.yaml"),
    "GOOSE_PROVIDER: openai\n",
  );
  expect(signedIn("goose", { ...empty, GOOSE_PATH_ROOT: root })).toBe(true);
  await mkdir(join(root, "xdg", "goose"), { recursive: true });
  await writeFile(join(root, "xdg", "goose", "config.yaml"), "");
  expect(signedIn("goose", empty)).toBe(true);
  const none = { HOME: root, XDG_CONFIG_HOME: join(root, "none") };
  expect(signedIn("goose", { ...none, GOOSE_PROVIDER: "openai" })).toBe(false);
  expect(
    signedIn("goose", {
      ...none,
      GOOSE_PROVIDER: "openai",
      OPENAI_API_KEY: "k",
    }),
  ).toBe(true);
});
