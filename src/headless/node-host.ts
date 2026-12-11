// The `Host` bundled harnesses run on in buzz-agent-host: real processes,
// files and a loopback MCP server, from Node instead of the desktop's native
// side. One install of each harness is on PATH, and credentials come from the
// environment, so there is no managed copy or login flow.
import { type ChildProcess, spawn as start } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type {
  Host,
  HostMcpServer,
  HostProcess,
  HostProcessOptions,
  McpHandler,
} from "../features/host/service";

/** What each manifest process id starts here. */
const PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  goose: [process.env.GOOSE_BIN ?? "goose", "acp"],
};
const MAX_BODY = 16 * 1024 * 1024;

const expand = (path: string, cwd?: string): string =>
  path.startsWith("~/")
    ? resolve(homedir(), path.slice(2))
    : resolve(cwd ? expand(cwd) : homedir(), path);

function processOf(child: ChildProcess): HostProcess {
  const exited = new Promise<number | null>((done) => {
    child.once("exit", (code) => done(code));
    child.once("error", () => done(null));
  });
  const write = (data: string) =>
    new Promise<void>((done, fail) =>
      child.stdin?.write(data, (error) => (error ? fail(error) : done())),
    );
  return {
    write,
    end: async (data) => {
      if (data) await write(data);
      child.stdin?.end();
    },
    kill: async () => {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    },
    exited,
  };
}

export function spawn(id: string, options: HostProcessOptions = {}) {
  const program = PROGRAMS[id];
  if (!program) return Promise.reject(new Error(`No process ${id} here`));
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [name, value] of Object.entries(options.env ?? {}))
    env[name] = value ?? undefined;
  const [command = "", ...args] = program;
  const child = start(command, [...args, ...(options.args ?? [])], {
    cwd: options.cwd && expand(options.cwd),
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  return Promise.resolve(processOf(child));
}

/** A Streamable HTTP MCP endpoint answering each POST with one JSON body. */
export function serveMcp(handler: McpHandler): Promise<HostMcpServer> {
  const token = randomBytes(32).toString("hex");
  const server = createServer(async (request, response) => {
    if (
      request.method !== "POST" ||
      request.url !== "/mcp" ||
      request.headers.authorization !== `Bearer ${token}`
    ) {
      response.writeHead(request.method === "POST" ? 401 : 405).end();
      return;
    }
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      if (body.length > MAX_BODY) return void response.writeHead(413).end();
    }
    try {
      const answer = await handler(JSON.parse(body));
      if (answer === undefined) return void response.writeHead(202).end();
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(answer));
    } catch {
      response.writeHead(400).end();
    }
  });
  const closed = new Promise<void>((done) => server.once("close", done));
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      done({
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
        close: () => new Promise((stopped) => server.close(() => stopped())),
        closed,
      });
    });
  });
}

export const nodeHost: Host = {
  headless: true,
  runCommand: () => Promise.resolve(null),
  async request({ url, method, headers, body, timeoutMs = 30_000 }) {
    const response = await fetch(url, {
      method: method ?? "GET",
      headers: headers ?? {},
      body: body ?? null,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    };
  },
  spawn,
  serveMcp,
  readFile: async (path, options) =>
    new Uint8Array(await readFile(expand(path, options?.cwd))),
  async resolveDirectory(path, options) {
    const full = expand(path);
    if (!isAbsolute(full)) throw new Error("Not an absolute path");
    if (options?.create !== false) await mkdir(full, { recursive: true });
    else if (!(await stat(full)).isDirectory())
      throw new Error("Not a directory");
    return realpath(full);
  },
  proxyEnvironment: () =>
    Promise.resolve({
      lists: [process.env.NO_PROXY ?? "", process.env.no_proxy ?? ""],
      proxied: [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
      ].some((name) => process.env[name]),
    }),
};
