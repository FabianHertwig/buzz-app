// @vitest-environment node
import { expect, it } from "vitest";
import { serveMcp, spawn } from "./node-host";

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
