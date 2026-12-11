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
import { nodeFileWrites, nodeHost, serveMcp, spawn } from "./node-host";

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
