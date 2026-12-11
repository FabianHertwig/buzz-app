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
  expect(toolEnv("goose", from)).not.toHaveProperty("BUZZ_AGENT_SECRET");
});
