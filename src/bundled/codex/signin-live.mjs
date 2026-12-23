// Buzz's installed Codex release, tested as setup tests a download, with a
// synthetic workspace ChatGPT sign-in and a loopback OpenAI that revokes it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "rolldown";

const installed =
  process.platform === "darwin"
    ? join(homedir(), "Library/Application Support/Buzz/codex")
    : join(homedir(), ".local/share/buzz/codex");
const version = (await readFile(join(installed, "current"), "utf8")).trim();
const root = await realpath(
  await mkdtemp(join(tmpdir(), "buzz-codex-signin-")),
);
const shared = join(root, "desktop");
const requests = [];
const openai = createServer((request, response) => {
  requests.push(`${request.method} ${request.url}`);
  request.resume();
  response.writeHead(401, { "Content-Type": "application/json" });
  response.end(
    JSON.stringify({
      error: request.url.startsWith("/oauth/token")
        ? { code: "refresh_token_invalidated", message: "revoked" }
        : { code: "token_expired", message: "expired" },
    }),
  );
});
// Codex reads these claims without checking the signature.
const jwt = (claims) =>
  `${[{ alg: "none" }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".")}.fixture`;
let rpc;
try {
  await new Promise((resolve) => openai.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${openai.address().port}`;
  const token = jwt({
    exp: 1,
    email: "fixture@example.com",
    // A workspace plan loads its managed configuration at startup.
    "https://api.openai.com/auth": {
      chatgpt_account_id: "fixture-account",
      chatgpt_user_id: "fixture-user",
      chatgpt_plan_type: "enterprise",
    },
  });
  await mkdir(shared);
  await writeFile(
    join(shared, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: token,
        access_token: token,
        refresh_token: "fixture-refresh",
        account_id: "fixture-account",
      },
      last_refresh: "2020-01-01T00:00:00Z",
    }),
  );
  await writeFile(
    join(shared, "config.toml"),
    `chatgpt_base_url = "${base}/backend-api/"\nopenai_base_url = "${base}/v1"\n`,
  );
  await build({
    input: {
      rpc: new URL("./rpc.ts", import.meta.url).pathname,
      setup: new URL("./setup.ts", import.meta.url).pathname,
    },
    output: { dir: root, entryFileNames: "[name].mjs", format: "esm" },
    transform: { define: { "import.meta.env": "{}" } },
    // As Vite does, `?raw` imports a file's text.
    plugins: [
      {
        name: "raw",
        load: async (id) =>
          id.endsWith("?raw")
            ? `export default ${JSON.stringify(await readFile(id.slice(0, -4), "utf8"))};`
            : null,
      },
    ],
  });
  const { AppServer, listModels } = await import(join(root, "rpc.mjs"));
  const { needsCodexSignIn } = await import(join(root, "setup.mjs"));
  const env = {
    ...process.env,
    HOME: root,
    CODEX_HOME: shared,
    CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${base}/oauth/token`,
  };
  rpc = new AppServer();
  // As setup tests a candidate: start its app server and list its models.
  const error = await rpc
    .open(async (id, options = {}) => {
      assert.equal(id, "app-server");
      const child = spawn(
        join(installed, version, "bin/codex"),
        ["app-server"],
        { env },
      );
      child.stdout.on("data", (data) => options.onStdout?.(String(data)));
      child.stderr.on("data", (data) => options.onStderr?.(String(data)));
      const exited = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      return {
        write: (data) =>
          new Promise((resolve, reject) =>
            child.stdin.write(data, (error) =>
              error ? reject(error) : resolve(),
            ),
          ),
        end: async () => child.stdin.end(),
        kill: async () => child.kill("SIGKILL"),
        exited,
      };
    })
    .then(() => listModels(rpc))
    .then(
      (models) => assert.fail(`listed ${models.length} models`),
      (error) => error,
    );
  assert.ok(requests.includes("POST /oauth/token"), requests.join(", "));
  assert.ok(needsCodexSignIn(error), `no Sign in for: ${error.message}`);
  console.log(
    `PASS: Codex ${version} refused the revoked sign-in with "${error.message}", which setup answers with Sign in; loopback OpenAI only`,
  );
} finally {
  await rpc?.close();
  openai.closeAllConnections();
  await new Promise((resolve) => openai.close(resolve));
  await rm(root, { recursive: true, force: true });
}
