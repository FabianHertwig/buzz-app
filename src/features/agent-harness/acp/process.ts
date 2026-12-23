import { writeJSON } from "../../agent-protection/json-stream";
// One ACP harness process, driven over line-delimited JSON-RPC. Each
// conversation is one ACP session in it. Each session gets its own loopback
// HTTP MCP server for its agent's Buzz tools, which the app serves and
// answers: the harness is given its address and token in `session/new`, never
// a Buzz key. What a harness adds to plain ACP comes from its `AcpHooks`.
import { isFinalMessage, MESSAGE_TOOLS } from "../../../buzz-mcp/session-tools";
import type {
  HostMcpServer,
  HostProcess,
  HostProcessOptions,
} from "../../host/service";
import { optionState } from "./options";
import { mcpFailureNote } from "../../agents/mcp-servers";
import { AcpSession, type ConfigOptions } from "./session";
import { allow, errorMessage, HintedError } from "./steps";
import type {
  AcpMcp,
  AcpHooks,
  Choice,
  InheritedServer,
  McpServer,
  PlatformTools,
  ServeMcp,
  Spawn,
  ToolServer,
} from "./types";

/** `prompt`, then what the agent is told of its failed MCP servers. */
const withNote = (prompt: string, note: string) =>
  prompt && note ? `${prompt}\n\n${note}` : prompt;
/** The Buzz tools that answer where people see it. A read, or a send that
 * failed, still leaves the harness's text to post. */
const ANSWERS = new Set<string>([...MESSAGE_TOOLS, "edit", "react"]);
const STOPPED =
  "Buzz stopped this session's tools: another program used their token";

/** How long a harness has to answer a request that starts it or opens or
 * closes a session. One that does not is stopped. A turn's prompt is never
 * timed. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** The HTTP MCP server every session declares; its tools are named
 * `buzz__<name>`. */
export const TOOL_SERVER = "buzz";

/** How long a harness that failed to start has to exit once stopped. */
export const STOP_TIMEOUT_MS = 5_000;

const STDERR_LIMIT = 4_000;

/** What a resumed session runs on, as far as Buzz knows: no provider a
 * choice names, so a harness's `select` reapplies the choice's. Its model is
 * unknown too: whatever the session was saved on. */
export const SAVED: Choice = { provider: "\u0000saved", model: "" };

/** Never reaches a harness, whatever its hooks or launch say: its Buzz tools
 * come over HTTP MCP, never a Buzz key. */
export const PROTECTED_ENV: Readonly<Record<string, null>> = {
  BUZZ_PRIVATE_KEY: null,
  BUZZ_AUTH_TAG: null,
  BUZZ_RELAY_URL: null,
};

/** Exit codes for a program that cannot be found or run, as a launcher
 * script's shell or `env` reports them. */
const MISSING_CODES = new Set([126, 127]);

type Wire = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message: string; data?: unknown };
};
type Pending = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};

type AcpLaunch = Readonly<{
  cwd: string;
  systemPrompt: string;
  title?: string;
  named?: (title: string) => void;
  tools?: ToolServer;
  choice?: () => Choice;
  /** Built-ins beside the Buzz tools, for harnesses that take them. */
  platform?: PlatformTools;
  /** Whether the session enables delegated subagents when supported. */
  subagents?: boolean;
  /** Replaces the harness's own base prompt with `systemPrompt` instead
   * of appending it, for small models that a long prompt throws off. */
  replacePrompt?: boolean;
  /** Keys the harness can find the session by later; only a harness
   * whose `newSessionMeta` sends them keeps them. */
  tags?: Readonly<Record<string, string>>;
  /** The id of a saved session to resume with `session/load`. It keeps
   * its name, so `title` and `named` are ignored. */
  load?: string;
  /** The id of a saved session to reopen; see `open`. */
  resume?: string;
  /** Given the session as soon as the harness has opened it, before it
   * is set up, so a caller can close one whose open then fails. */
  onSession?: (session: AcpSession) => void;
  /** Opens without the harness deadline, for a caller that bounds the
   * wait itself: one that runs late would stop the process. */
  untimed?: boolean;
  mcp?: AcpMcp;
}>;

export class AcpProcess {
  readonly exited: Promise<number | null>;
  private readonly notifications = new Set<
    (method: string, params: Record<string, unknown>) => void
  >();
  onNotification(
    listener: (method: string, params: Record<string, unknown>) => void,
  ) {
    this.notifications.add(listener);
    return () => {
      this.notifications.delete(listener);
    };
  }
  private readonly sessions = new Map<string, AcpSession>();
  /** Sessions whose close is in flight or failed. Keyed by the session
   * itself, so one resumed under the same id is torn down afresh. */
  private readonly closing = new WeakMap<
    AcpSession,
    Promise<Error | undefined>
  >();
  /** How many of `closing` each session id has, for `load` to refuse. */
  private readonly unclosed = new Map<string, number>();
  /** Saved sessions being resumed, each by one `open` at a time. */
  private readonly loading = new Set<string>();
  private readonly calls = new Map<number, Pending>();
  private requests = 0;
  private readonly parts: string[] = [];
  private reading = false;
  private nested: string[] | undefined;
  private stderr = "";
  private alive = true;
  private code: number | null | undefined;
  private capabilities: Readonly<Record<string, unknown>> = {};
  /** Whether what the harness says of this session is its past: it replays
   * one it loads before it answers. */
  replays(sessionId: string) {
    return (
      this.loading.has(sessionId) || !!this.sessions.get(sessionId)?.replaying
    );
  }
  /** Updates for sessions read here without being opened: a transcript. */
  private readonly listeners = new Map<
    string,
    (update: Record<string, unknown>) => void
  >();
  /** Whether the harness names untitled sessions, read once. */
  private naming: Promise<boolean> | undefined;

  private constructor(
    private readonly process: HostProcess,
    readonly hooks: AcpHooks,
    private readonly serve: ServeMcp | undefined,
  ) {
    this.exited = process.exited.then((code) => {
      this.alive = false;
      this.code = code;
      const error = new Error(
        this.stderr.trim().split("\n").at(-1) ||
          `${hooks.label} exited (${code ?? "signal"})`,
      );
      for (const call of this.calls.values()) call.reject(error);
      this.calls.clear();
      for (const session of this.sessions.values()) {
        session.fail(error.message);
        void session.server?.close();
      }
      this.sessions.clear();
      return code;
    });
  }

  /** Starts the harness with `args` and checks it can reach the Buzz tools.
   * Sessions with tools need `serve`, which starts their MCP server. Once
   * `signal` aborts, it stops the harness and rejects. */
  static async start(
    spawn: Spawn,
    hooks: AcpHooks,
    launch: Readonly<{
      cwd: string;
      args?: readonly string[];
      env?: Readonly<Record<string, string | null>>;
      serve?: ServeMcp;
      signal?: AbortSignal;
      /** Set for a start someone waits on now, such as a turn's: at the
       * host's process limit it asks other plugins to stop an idle process. */
      makeRoom?: HostProcessOptions["makeRoom"];
      /** The one agent the harness runs: its tools get its Buzz credential. */
      agent?: Readonly<{ pubkey: string; relay: string }>;
      /** Given the harness as soon as it has started, before `initialize`, so
       * a caller can keep one whose start fails until it has exited. */
      onProcess?: (acp: AcpProcess) => void;
      secrets?: HostProcessOptions["secrets"];
    }>,
  ) {
    const { signal } = launch;
    signal?.throwIfAborted();
    let acp: AcpProcess | undefined;
    const early: string[] = [];
    const earlyErrors: string[] = [];
    const spawning = spawn(hooks.program, {
      cwd: launch.cwd,
      ...(launch.args ? { args: launch.args } : {}),
      env: { ...hooks.env, ...launch.env, ...PROTECTED_ENV },
      agentCredential: !!launch.agent,
      ...(launch.secrets && { secrets: launch.secrets }),
      ...(launch.makeRoom && { makeRoom: launch.makeRoom }),
      ...(launch.secrets?.includes("agent-env") &&
        launch.agent && { envAgent: launch.agent.pubkey }),
      onStdout: (data) => (acp ? acp.read(data) : early.push(data)),
      onStderr: (data) => {
        if (acp) acp.readError(data);
        else if (hooks.diagnoseStartup) earlyErrors.push(data);
      },
    }).catch((error: unknown) => {
      throw /os error [23]\b|no such file|not found|cannot find the path/i.test(
        errorMessage(error),
      )
        ? missingError(hooks)
        : error;
    });
    // A cancel while the host starts it rejects at once; the harness that
    // starts after it is stopped.
    const process = await new Promise<HostProcess>((resolve, reject) => {
      const cancel = () => {
        reject(signal?.reason);
        void spawning.then((late) => late.kill()).catch(() => undefined);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      void spawning
        .then(resolve, reject)
        .finally(() => signal?.removeEventListener("abort", cancel));
    });
    if (launch.agent)
      await process.actAs?.(launch.agent).catch((error: unknown) => {
        void process.kill();
        throw error;
      });
    acp = new AcpProcess(process, hooks, launch.serve);
    launch.onProcess?.(acp);
    for (const data of earlyErrors) acp.readError(data);
    for (const data of early) acp.read(data);
    // A cancel rejects the pending `initialize` at once, clearing its
    // deadline, whether or not the harness ever exits.
    const abort = () => {
      for (const call of acp.calls.values()) call.reject(signal?.reason);
      acp.calls.clear();
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const init = (await acp.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: hooks.clientCapabilities ?? {},
          clientInfo: { name: "buzz", version: "1" },
        },
        REQUEST_TIMEOUT_MS,
      )) as {
        agentCapabilities?: Record<string, unknown> & {
          mcpCapabilities?: { http?: boolean };
        };
      };
      signal?.throwIfAborted();
      acp.capabilities = init.agentCapabilities ?? {};
      if (init.agentCapabilities?.mcpCapabilities?.http !== true)
        throw new Error(
          `This ${hooks.label} cannot reach Buzz tools (no HTTP MCP support)`,
        );
    } catch (error) {
      if (signal?.aborted) {
        void acp.stop(STOP_TIMEOUT_MS);
        throw signal.reason;
      }
      // Rejects once it has exited or the time limit has passed; a caller
      // that must keep one still running takes it through `onProcess`.
      await acp.stop(STOP_TIMEOUT_MS);
      // A launcher whose program can't be found or run exits before it
      // answers.
      if (hooks.diagnoseStartup && MISSING_CODES.has(acp.code ?? 0))
        throw missingError(hooks);
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    return acp;
  }

  get running() {
    return this.alive;
  }
  get busy() {
    return [...this.sessions.values()].some((session) => session.busy);
  }
  /** The `agentCapabilities` the harness answered `initialize` with. */
  get agentCapabilities() {
    return this.capabilities;
  }
  /** Whether `initialize` advertised `sessionCapabilities[name]`. */
  advertises(name: string) {
    const session = this.capabilities.sessionCapabilities as
      | Record<string, unknown>
      | null
      | undefined;
    const value = session?.[name];
    return typeof value === "object" && value !== null;
  }

  /** Opens a new session in `cwd`, named `title`, whose system prompt has
   * `systemPrompt` appended. With `named`, the harness names it instead when
   * it names sessions, and `named` takes that name. `tools` answers its Buzz
   * tools; without them it has no tools at all. Each turn runs on the
   * provider and model `choice` gives as it starts. With `load`, it resumes
   * that saved session instead, or fails: never a new one in its place.
   * With `resume`, it opens that saved session instead, through
   * `session/resume` when advertised, else a replayed `session/load`, and
   * throws when neither is: it gets no instructions and no name, since it
   * has both. */
  async open(launch: AcpLaunch): Promise<AcpSession> {
    const { load } = launch;
    if (load === undefined) return this.opening(launch);
    const { label } = this.hooks;
    if (this.capabilities.loadSession !== true)
      throw new Error(`This ${label} cannot resume a session`);
    // Whether a harness keeps a `session/new` system prompt is unknown.
    if (
      launch.systemPrompt &&
      !this.hooks.systemPrompt &&
      this.advertises("systemPrompt")
    )
      throw new Error(
        `This ${label} cannot resume a session with its system prompt`,
      );
    if (this.sessions.has(load) || this.loading.has(load))
      throw new Error(`This ${label} session is already open`);
    // Including a close the harness never acknowledged.
    if (this.unclosed.has(load))
      throw new Error(`This ${label} session has not finished closing`);
    this.loading.add(load);
    try {
      return await this.opening(launch);
    } finally {
      this.loading.delete(load);
    }
  }

  private async opening(launch: AcpLaunch): Promise<AcpSession> {
    const { hooks } = this;
    const { load, resume, systemPrompt } = launch;
    const reopen = !resume
      ? undefined
      : this.advertises("resume")
        ? "session/resume"
        : this.capabilities.loadSession === true
          ? "session/load"
          : undefined;
    if (resume && !reopen)
      throw new Error(`This ${hooks.label} can't resume sessions`);
    const prompting = !!systemPrompt && !hooks.systemPrompt;
    const standard = prompting && this.advertises("systemPrompt");
    const named =
      load === undefined && launch.named && (await this.names())
        ? launch.named
        : undefined;
    const title = named || load !== undefined ? undefined : launch.title;
    const provider = launch.choice?.().provider ?? "";
    let server: HostMcpServer | undefined;
    // The harness connects while it opens the session, before it is known here.
    let session: AcpSession | undefined;
    const { tools } = launch;
    if (tools) {
      if (!this.serve)
        throw new Error(`This ${hooks.label} serves no Buzz tools`);
      server = hooks.sharedMcpSession?.({
        ...(launch.platform ? { platform: launch.platform } : {}),
        ...(launch.subagents ? { subagents: true } : {}),
      })
        ? await this.serve((message) => this.mcp(tools, session, message), {
            sharedSession: true,
          })
        : await this.serve((message) => this.mcp(tools, session, message));
    }
    const buzz: McpServer | undefined = server && {
      type: "http",
      name: TOOL_SERVER,
      url: server.url,
      headers: server.headers,
    };
    // The host stops a server whose token a second client used, so the
    // session's tools may be someone else's. A session closed here has
    // already left `sessions`.
    let stopped = false;
    void server?.closed.then(() => {
      stopped = true;
      if (session && this.sessions.get(session.id) === session) {
        session.fail(STOPPED);
        void this.close(session);
      }
    });
    // The harness's own servers win a name: the agent's of it is skipped.
    // Without a server or one turned on, none is needed.
    let inherited: readonly InheritedServer[];
    try {
      inherited =
        launch.mcp &&
        !launch.mcp.strict &&
        (launch.mcp.servers.length || launch.mcp.enabledInherited.length) &&
        hooks.inheritedServers
          ? await hooks.inheritedServers(this, launch.untimed)
          : [];
    } catch (error) {
      void server?.close();
      throw error;
    }
    const names = new Set(inherited.map((i) => i.name));
    // Names compare as the harness keys them, whatever their case.
    const taken = new Set([...names, TOOL_SERVER].map((n) => n.toLowerCase()));
    const own =
      launch.mcp && !launch.mcp.strict
        ? launch.mcp.servers.filter((s) => !taken.has(s.name.toLowerCase()))
        : [];
    // The agent's servers it sent: a failure of any other name is the harness's.
    const sent = new Set(own.map((s) => s.name));
    const mcpServers = [...own, ...(buzz ? [buzz] : [])];
    const on = launch.mcp?.strict
      ? []
      : inherited.filter((i) => launch.mcp?.enabledInherited.includes(i.name));
    // goose says which servers failed as it opens the session.
    const failures = (opened: unknown) => {
      const results = (opened as { _meta?: { extensionResults?: unknown } })
        ?._meta?.extensionResults;
      const failed = Array.isArray(results)
        ? Object.fromEntries(
            results
              .filter((r) => r?.success === false && sent.has(r.name))
              .map((r) => [r.name, String(r.error ?? "unknown error")]),
          )
        : {};
      return mcpFailureNote(launch.mcp?.onFailures?.(failed) ?? {});
    };
    if (resume && reopen) {
      session = new AcpSession(this, resume, server, launch.choice, {
        provider,
        model: "",
      });
      session.resumed = true;
      session.replaying = reopen === "session/load";
      session.reopening = true;
      this.sessions.set(resume, session);
      launch.onSession?.(session);
      try {
        const result = (await this.request(
          reopen,
          {
            sessionId: resume,
            cwd: launch.cwd,
            mcpServers,
          },
          REQUEST_TIMEOUT_MS,
        )) as { configOptions?: unknown } | undefined;
        session.mcpNote = failures(result);
        // Without a system prompt to carry it, the next prompt leads with it.
        if (!hooks.systemPrompt) session.preamble = session.mcpNote;
        session.replaying = false;
        session.reopening = false;
        // An answer without options keeps what reopening reported.
        session.replace(result?.configOptions);
        if (stopped) throw new Error(STOPPED);
      } catch (error) {
        void this.close(session);
        throw error;
      }
      return session;
    }
    let sessionId: string;
    let opened: ConfigOptions;
    const timeout = launch.untimed ? undefined : REQUEST_TIMEOUT_MS;
    try {
      // Replayed history arrives before the answer, while the session is
      // not yet in `sessions`, so none of it reaches the session.
      if (load !== undefined) {
        sessionId = load;
        // ACP's load answer may be `null`: it offers no settings.
        opened = ((await this.request(
          "session/load",
          { sessionId, cwd: launch.cwd, mcpServers },
          timeout,
        )) ?? {}) as ConfigOptions;
      } else
        ({ sessionId, ...opened } = (await this.request(
          "session/new",
          {
            cwd: launch.cwd,
            mcpServers,
            ...(standard && {
              systemPrompt: {
                mode: "append",
                content: [{ type: "text", text: systemPrompt }],
              },
            }),
            ...(hooks.newSessionMeta && {
              _meta: hooks.newSessionMeta(buzz, {
                ...(title ? { title } : {}),
                provider,
                ...(launch.platform ? { platform: launch.platform } : {}),
                ...(launch.tags ? { tags: launch.tags } : {}),
                ...(launch.subagents ? { subagents: true } : {}),
                // Without a list, as before lists: only the Buzz tools.
                ...(!launch.mcp || launch.mcp.strict
                  ? { strict: true }
                  : { servers: own, inherited: on }),
              }),
            }),
          },
          timeout,
        )) as ConfigOptions & { sessionId: string });
    } catch (error) {
      void server?.close();
      throw error;
    }
    const mcpNote = failures(opened);
    session = new AcpSession(
      this,
      sessionId,
      server,
      launch.choice,
      // A resumed session runs on whatever it was saved with (goose 1.57.0
      // keeps its saved provider), so its first turn puts it on the choice.
      load === undefined ? { provider, model: "" } : { ...SAVED },
      // A resumed conversation already opens with it.
      prompting && load === undefined
        ? standard
          ? mcpNote
          : withNote(systemPrompt, mcpNote)
        : "",
    );
    session.mcpNote = mcpNote;
    session.offer(opened);
    session.named = named;
    session.state = optionState(opened.configOptions);
    session.untimed = !!launch.untimed;
    this.sessions.set(sessionId, session);
    launch.onSession?.(session);
    if (stopped) {
      void this.close(session);
      throw new Error(STOPPED);
    }
    try {
      if (systemPrompt && hooks.systemPrompt)
        await hooks.systemPrompt(
          this,
          sessionId,
          withNote(systemPrompt, mcpNote),
          launch.replacePrompt,
          launch.untimed,
        );
      // A loaded session kept the ones it turned off when it was new.
      if (load === undefined && launch.mcp && !launch.mcp.strict)
        await hooks.disableInherited?.(
          this,
          sessionId,
          {
            inherited: [...names],
            on,
            servers: own,
            ...(launch.subagents ? { subagents: true } : {}),
          },
          launch.untimed,
        );
    } catch (error) {
      void this.close(session);
      throw error;
    }
    return session;
  }

  /** Whether an open session can be given a new system prompt in place. */
  get repromptable() {
    return !!this.hooks.systemPrompt;
  }
  /** Gives an open session `systemPrompt` in place of the one it was opened
   * with, keeping its conversation. */
  async reprompt(session: AcpSession, systemPrompt: string, untimed = false) {
    await this.hooks.systemPrompt?.(
      this,
      session.id,
      withNote(systemPrompt, session.mcpNote),
      undefined,
      untimed,
    );
  }

  private names() {
    const { names } = this.hooks;
    this.naming ??= names ? names(this) : Promise.resolve(false);
    return this.naming;
  }

  /** Ends a session. Its turn, if any, is cancelled first. The harness is
   * asked to close it only when it says it can. A close already started is
   * shared, and one that failed stays failed while the harness runs: `strict`
   * rejects with it, as with a harness that cannot acknowledge one. Once the
   * harness has exited the session counts as closed. An `untimed` session's
   * close waits for its answer without the harness deadline. */
  async close(session: AcpSession, strict = false) {
    let ending = this.closing.get(session);
    if (!ending) {
      if (!this.sessions.delete(session.id)) return;
      ending = this.end(session);
      this.closing.set(session, ending);
      const { id } = session;
      this.unclosed.set(id, (this.unclosed.get(id) ?? 0) + 1);
      const settled = (failure?: unknown) => {
        if (failure) return;
        this.closing.delete(session);
        const left = (this.unclosed.get(id) ?? 1) - 1;
        if (left) this.unclosed.set(id, left);
        else this.unclosed.delete(id);
      };
      void ending.then(settled, settled);
    }
    const failure = await ending;
    if (failure && strict && this.alive) throw failure;
  }
  private async end(session: AcpSession) {
    session.fail("The session was closed");
    void session.server?.close();
    if (!this.alive) return;
    this.notify("session/cancel", { sessionId: session.id });
    if (this.hooks.closeSession !== "always" && !this.advertises("close"))
      return new Error("The harness cannot acknowledge session retirement");
    try {
      await this.request(
        "session/close",
        { sessionId: session.id },
        session.untimed ? undefined : REQUEST_TIMEOUT_MS,
      );
    } catch (error) {
      console.warn(`${this.hooks.label} did not close a session`, error);
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  /** Sends `sessionId`'s updates to `listener` until the returned stop is
   * called: for a session read here, never opened. */
  listen(
    sessionId: string,
    listener: (update: Record<string, unknown>) => void,
  ) {
    this.listeners.set(sessionId, listener);
    return () => {
      if (this.listeners.get(sessionId) === listener)
        this.listeners.delete(sessionId);
    };
  }

  kill() {
    return this.process.kill();
  }

  /** Stops the harness, and resolves once it has exited or `timeout` ms
   * have passed, whichever is first. */
  async stop(timeout = REQUEST_TIMEOUT_MS) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.kill()
        .catch(() => undefined)
        .then(() => this.exited),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeout);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /** Sends a request and resolves with its result. When the harness does not
   * answer within `timeout` ms it is stopped, which fails its sessions. */
  request(method: string, params: Record<string, unknown>, timeout?: number) {
    const { label } = this.hooks;
    if (!this.alive)
      return Promise.reject(new Error(`${label} is not running`));
    const id = ++this.requests;
    const answer = new Promise<unknown>((resolve, reject) => {
      if (timeout === undefined) return this.calls.set(id, { resolve, reject });
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(
          new Error(
            `${label} did not answer ${method} in ${Math.round(timeout / 1000)}s`,
          ),
        );
        void this.kill();
      }, timeout);
      this.calls.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    this.write({ jsonrpc: "2.0", id, method, params }).catch((error) => {
      this.calls.get(id)?.reject(new Error(String(error)));
      this.calls.delete(id);
    });
    return answer;
  }
  notify(method: string, params: Record<string, unknown>) {
    void this.write({ jsonrpc: "2.0", method, params }).catch(() => undefined);
  }

  private write(message: Wire) {
    return writeJSON(this.process, message);
  }
  private readError(data: string) {
    this.stderr = (this.stderr + data).slice(-STDERR_LIMIT);
  }
  private read(data: string) {
    // A notification can synchronously produce more stdout. Finish the
    // current chunk (including its partial line) before consuming it.
    if (this.reading) {
      this.nested ??= [];
      this.nested.push(data);
      return;
    }
    this.reading = true;
    try {
      this.readChunk(data);
      if (this.nested) for (const chunk of this.nested) this.readChunk(chunk);
    } finally {
      this.reading = false;
      this.nested = undefined;
    }
  }
  private readChunk(data: string) {
    // A history export can span hundreds of chunks. Keep the pieces until
    // the newline so each search and copy covers only new input.
    let start = 0;
    while (start < data.length) {
      const newline = data.indexOf("\n", start);
      if (newline < 0) {
        const tail = data.slice(start);
        // A slice can keep a whole export alive. JSON copies just the tail
        // and preserves a surrogate pair split across chunks.
        this.parts.push(
          start > tail.length ? JSON.parse(JSON.stringify(tail)) : tail,
        );
        return;
      }
      let line = data.slice(start, newline);
      start = newline + 1;
      if (this.parts.length) {
        this.parts.push(line);
        line = this.parts.join("");
        this.parts.length = 0;
      }
      line = line.trim();
      if (!line) continue;
      let message: Wire;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message === null) continue;
      try {
        this.handle(message);
      } catch (error) {
        // A failed callback must not discard later replies in this chunk.
        console.error(
          `${this.hooks.label} could not handle an ACP message`,
          error,
        );
      }
    }
  }
  private handle(message: Wire) {
    const { id, method } = message;
    if (method === undefined) {
      if (typeof id !== "number") return;
      const call = this.calls.get(id);
      this.calls.delete(id);
      if (message.error)
        call?.reject(
          Object.assign(new Error(errorMessage(message.error)), {
            code: message.error.code,
            data: message.error.data,
          }),
        );
      else call?.resolve(message.result);
      return;
    }
    if (id === undefined || id === null) {
      if (method === "session/update") this.update(message.params ?? {});
      for (const listener of this.notifications)
        listener(method, message.params ?? {});
      return;
    }
    void this.answer(id, method, message.params ?? {});
  }
  private update(params: Record<string, unknown>) {
    const id = String(params.sessionId);
    const update = params.update as Record<string, unknown> | undefined;
    if (!update) return;
    if (this.hooks.acceptSessionUpdate?.(update) !== false)
      this.sessions.get(id)?.update(update);
    this.listeners.get(id)?.(update);
  }
  /** Answers what the harness asks its client: since tools run without
   * asking, any permission prompt with allow, unless it only inspects. */
  private async answer(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ) {
    let reply: Wire;
    if (method === "session/request_permission")
      reply = {
        jsonrpc: "2.0",
        id,
        result: {
          outcome: this.hooks.readOnly
            ? { outcome: "cancelled" }
            : allow(params, this.hooks.allowOnce),
        },
      };
    else
      reply = {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Buzz does not handle ${method}` },
      };
    return this.write(reply).catch(() => undefined);
  }
  /** One MCP message for a session's Buzz tools, answered with its JSON-RPC
   * response; a notification gets none. A final message that succeeded ends
   * its turn. The host answers a throw with an internal error. */
  private async mcp(
    tools: ToolServer,
    session: AcpSession | undefined,
    message: unknown,
  ): Promise<Wire | undefined> {
    const { id, method = "", params } = (message ?? {}) as Wire;
    if (id === undefined || id === null) return undefined;
    const pinned = session?.parity?.pinned;
    const request = { id, method, params };
    const signal =
      session?.signal ?? AbortSignal.abort(new Error("The turn has ended"));
    const current = session?.current();
    const context = session?.contextTokens;
    const response = (await tools(
      session?.conversation,
      request,
      signal,
      context,
      pinned,
      session?.normalCompletionReason,
    )) as Wire;
    const call = (params ?? {}) as {
      name?: unknown;
      arguments?: { final?: unknown };
      _meta?: Record<string, unknown>;
    };
    const worked =
      method === "tools/call" &&
      !response.error &&
      !(response.result as { isError?: unknown } | undefined)?.isError;
    // On a shared MCP server, delegated subagents carry their own session id in
    // `_meta["agent-session-id"]`; only calls from the parent session mark its
    // turn answered or finished.
    const caller = call._meta?.["agent-session-id"];
    const fromParent =
      session !== undefined &&
      !signal.aborted &&
      current?.() &&
      (caller === undefined || caller === session.id);
    if (worked && fromParent && ANSWERS.has(String(call.name)))
      session.answered();
    // goose names the ACP tool call behind an MCP call in its `_meta`.
    const toolCall = call._meta?.["agent-tool-call-request-id"];
    if (worked && fromParent && isFinalMessage(call.name, call.arguments))
      session.finished(typeof toolCall === "string" ? toolCall : undefined);
    return response;
  }
}

/** The missing program's error, with its hint when the hooks give one. */
const missingError = ({ missing, missingHint }: AcpHooks) =>
  missingHint ? new HintedError(missing, missingHint) : new Error(missing);
