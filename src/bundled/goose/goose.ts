// goose on the shared ACP client: one `goose-acp` process, with goose's
// extensions for the system prompt, steering, and per-turn provider and model
// picks. Each session's Buzz tools reach goose over HTTP MCP, never a Buzz key.
import { sessionTools } from "../../buzz-mcp/session-tools";
import {
  AcpProcess,
  REQUEST_TIMEOUT_MS,
  SAVED,
  STOP_TIMEOUT_MS,
  TOOL_SERVER,
} from "../../features/agent-harness/acp/process";
import type {
  AcpSession,
  ConfigOptions,
} from "../../features/agent-harness/acp/session";
import { codeOf, errorMessage } from "../../features/agent-harness/acp/steps";
import type { HostProcessOptions } from "../../features/host/service";
import type {
  AcpHooks,
  InheritedServer,
  ServeMcp,
  Spawn,
} from "../../features/agent-harness/acp/types";

export {
  REQUEST_TIMEOUT_MS,
  TOOL_SERVER,
} from "../../features/agent-harness/acp/process";
export { stepLabel } from "../../features/agent-harness/acp/steps";
export type {
  ActivityReceipt,
  Choice,
  ServeMcp,
  Settled,
  Spawn,
  ToolServer,
} from "../../features/agent-harness/acp/types";

export type GooseProcess = AcpProcess;
export type GooseSession = AcpSession;
/** The desktop host's `spawn` and `resolveDirectory`, which goose starts with. */
export type GooseHost = Readonly<{
  spawn: Spawn;
  resolveDirectory(path: string): Promise<string>;
}>;

/** A goose built-in extension for `session/new`; `available_tools` limits it
 * to the listed tools. */
export type PlatformExtension = Readonly<{
  type: "platform";
  name: string;
  available_tools?: readonly string[];
}>;

const DEVELOPER: PlatformExtension = { type: "platform", name: "developer" };
const SUMMON: PlatformExtension = { type: "platform", name: "summon" };
const defaultPlatform = (
  protectedProcess: boolean,
  subagents?: boolean,
): readonly PlatformExtension[] =>
  !protectedProcess && subagents ? [DEVELOPER, SUMMON] : [DEVELOPER];
const hasSummon = (platform: readonly unknown[]) =>
  platform.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { type?: unknown }).type === "platform" &&
      (entry as { name?: unknown }).name === "summon",
  );
/** goose's provider id for the provider and model its config picks. */
const CONFIGURED = "goose";

/** What every `goose-acp` runs with: tools run without asking, and no Buzz
 * identity reaches it from the app's environment. Nor does a provider or
 * model, which goose would prefer to each session's.
 *
 * These win over the agent's Environment settings and goose's config, so a
 * user can't change them. Keep this to what Buzz needs to work; never add a
 * user tunable such as `GOOSE_MAX_TURNS` (#4550, reverted in #4882). */
export const ENV: Readonly<Record<string, string | null>> = {
  GOOSE_MODE: "auto",
  GOOSE_TOOL_DEFERRAL: "lookup",
  GOOSE_TOOL_DEFERRAL_ALWAYS_LOAD: sessionTools()
    .filter((tool) => tool.load === "always")
    .map((tool) => `buzz__${tool.name}`)
    .join(","),
  BUZZ_PRIVATE_KEY: null,
  BUZZ_AUTH_TAG: null,
  BUZZ_RELAY_URL: null,
  GOOSE_PROVIDER: null,
  GOOSE_MODEL: null,
  GOOSE_LIVE_VOICE_ENABLED: "false",
  GOOSE_LIVE_VOICE_ENDPOINT: null,
  GOOSE_LIVE_VOICE_MODEL: null,
  GOOSE_LIVE_VOICE_API_KEY: null,
  GOOSE_LIVE_VOICE: null,
};

/** A packaged Databricks workspace, which goose prefers to its own config. */
const databricks = (): Record<string, string> => {
  const host = import.meta.env.VITE_BUZZ_DATABRICKS_HOST;
  return host ? { DATABRICKS_HOST: host } : {};
};

/** goose's `name_to_key`: the key it gives an extension of this name. */
const extensionKey = (name: string) =>
  name
    .replace(/\s/g, "")
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .toLowerCase();

/** Names goose gives its own built-in extensions (`PLATFORM_EXTENSIONS` and
 * its default `developer` in v1.62.0), which an agent's server can't take. */
export const GOOSE_RESERVED = [
  "analyze",
  "todo",
  "apps",
  "chatrecall",
  "extensionmanager",
  "scheduler",
  "summon",
  "summarize",
  "code_execution",
  "developer",
  "tom",
] as const;

/** goose's own extensions an agent never gets turned on from goose's config:
 * `developer` always runs, `extensionmanager` could start any extension of
 * goose's config whatever the agent's list says, and `summon` is controlled by
 * the device-level Goose subagents setting instead. */
export const NOT_OFFERED: ReadonlySet<string> = new Set([
  "developer",
  "extensionmanager",
  "summon",
]);

/** The extensions in goose's own config, which `enabled` says it loads,
 * with each one's definition as `session/new` takes it. */
export async function configExtensions(
  goose: Pick<AcpProcess, "request">,
  untimed?: boolean,
): Promise<
  readonly Readonly<{
    configKey: string;
    enabled: boolean;
    extension: unknown;
  }>[]
> {
  const { extensions } = (await goose.request(
    "_goose/unstable/config/extensions/list",
    {},
    untimed ? undefined : REQUEST_TIMEOUT_MS,
  )) as {
    extensions?: {
      configKey?: unknown;
      enabled?: unknown;
      extension?: unknown;
    }[];
  };
  return (extensions ?? []).flatMap((e) =>
    typeof e.configKey === "string"
      ? [
          {
            configKey: e.configKey,
            enabled: e.enabled === true,
            extension: e.extension,
          },
        ]
      : [],
  );
}

/** Whether `enabledExtensions` can carry the agent's servers and the
 * extensions turned `on`: v1.62.0 refuses a stdio server's env there, ignores
 * `mcpServers` beside it, and its list of an extension drops inline `envs`
 * and `cwd`, which goose's config gives only when it loads the extension. */
const selects = (
  servers: readonly Readonly<Record<string, unknown>>[],
  on: readonly InheritedServer[],
) =>
  !servers.some((s) => Array.isArray(s.env) && s.env.length) &&
  !on.some((i) => i.local);

/** The extensions in goose's config with inline `envs` or a `cwd`. */
async function local(
  goose: Pick<AcpProcess, "request">,
  untimed?: boolean,
): Promise<ReadonlySet<string>> {
  const { value } = (await goose.request(
    "_goose/unstable/config/read",
    { key: "extensions", isSecret: false },
    untimed ? undefined : REQUEST_TIMEOUT_MS,
  )) as { value?: unknown };
  const set = (v: unknown) =>
    v !== undefined &&
    v !== null &&
    v !== "" &&
    !(typeof v === "object" && !Object.keys(v).length);
  return new Set(
    Object.entries(value && typeof value === "object" ? value : {})
      .filter(([, e]) => {
        const x = (e ?? {}) as { envs?: unknown; cwd?: unknown };
        return set(x.envs) || set(x.cwd);
      })
      .map(([key]) => extensionKey(key)),
  );
}

const gooseHooks = (protectedProcess: boolean): AcpHooks => ({
  label: "goose",
  program: "goose",
  missing: "goose-acp is missing from this Buzz build.",
  env: ENV,
  clientCapabilities: { _meta: { goose: { customNotifications: true } } },
  acceptSessionUpdate: (update) =>
    (update._meta as { goose?: { liveTranscript?: unknown } } | undefined)
      ?.goose?.liveTranscript !== true,
  // goose is asked to close every session, advertised or not.
  closeSession: "always",
  // A stopped voice interaction holds the session until goose has saved its
  // transcript, after it has answered the stop and ended delegated work.
  // Exactly goose's refusal before a prompt runs (`StartRunError::
  // LiveVoiceInteractionExists`), never an error quoting it after.
  heldByOther: (error) =>
    codeOf(error) === -32602 &&
    (error as { data?: unknown }).data ===
      "session already has an active Live run",
  // goose names an untitled session with a model call, unless its config
  // sets `GOOSE_DISABLE_SESSION_NAMING`.
  names: (goose) =>
    goose
      .request(
        "_goose/unstable/config/read",
        { key: "GOOSE_DISABLE_SESSION_NAMING", isSecret: false },
        REQUEST_TIMEOUT_MS,
      )
      .then(
        (result) => {
          const { value } = result as { value?: unknown };
          return value !== true && value !== "true";
        },
        () => true,
      ),
  newSessionMeta: (
    buzz,
    {
      title,
      provider,
      platform,
      tags,
      strict,
      servers = [],
      inherited = [],
      subagents,
    },
  ) => ({
    // A strict session's whole tool set: goose's developer tools (plus
    // `summon` when subagents are enabled for unprotected Goose) and the Buzz
    // tools, so extensions in the owner's goose config and plugins never load
    // into it. The pinned Goose persists this list, including the Buzz MCP
    // token; aaif-goose/goose#12908 is not in v1.62.0. Keep the entry until
    // upstream supports client MCP servers alongside this allowlist. The
    // non-persistence acceptance test remains a known failure.
    // Mesh sessions pass a narrower `platform` set (see mesh-compute).
    ...(strict || platform
      ? {
          enabledExtensions: buzz
            ? [
                ...(platform ?? defaultPlatform(protectedProcess, subagents)),
                { type: "mcp", server: buzz },
              ]
            : [],
        }
      : // Any other session's too, with the extensions of goose's config
        // the owner turned on and the agent's servers. One whose stdio
        // server has env, or an extension turned on has inline `envs` or a
        // `cwd`, opens with goose's own instead, and `disableInherited`
        // removes those not turned on.
        selects(servers, inherited)
        ? {
            enabledExtensions: [
              ...defaultPlatform(protectedProcess, subagents),
              ...inherited
                // A reserved name alone, without goose's entry, isn't loaded.
                .filter((e) => e.extension && !NOT_OFFERED.has(e.name))
                .map((e) => e.extension),
              ...servers.map((server) => ({ type: "mcp", server })),
              ...(buzz ? [{ type: "mcp", server: buzz }] : []),
            ],
          }
        : {}),
    ...(title ? { sessionTitle: title } : {}),
    // On the provider's default model, whatever goose's config holds.
    ...(provider ? { provider } : {}),
    // Indexed by goose, so `session/list` finds the session by them.
    ...(tags ? { tags } : {}),
  }),
  inheritedServers: async (goose, untimed) => {
    const [extensions, carried] = await Promise.all([
      configExtensions(goose, untimed),
      local(goose, untimed),
    ]);
    return [
      ...GOOSE_RESERVED.map((name) => ({ name })),
      // Only those `session/new` loads: one `enabled: false` leaves its name
      // to the agent's servers.
      ...extensions
        .filter((e) => e.enabled)
        .map((e) => ({
          name: e.configKey,
          extension: e.extension,
          ...(carried.has(e.configKey) ? { local: true } : {}),
        })),
    ];
  },
  disableInherited: async (
    goose,
    sessionId,
    { inherited, on, servers, subagents },
    untimed,
  ) => {
    // A session `enabledExtensions` opened has only what it lists.
    if (selects(servers, on)) return;
    const allowSummon = !protectedProcess && !!subagents;
    const kept = new Set(
      [
        ...on.map((i) => i.name),
        ...servers.map((s) => s.name),
        TOOL_SERVER,
      ].map(extensionKey),
    );
    // No server's name, however written, keeps one goose never offers.
    for (const name of NOT_OFFERED) kept.delete(name);
    kept.add("developer");
    if (allowSummon) kept.add("summon");
    // The session's own list also has goose's plugin MCP servers, which its
    // config list doesn't.
    const { extensions = [] } = (await goose.request(
      "_goose/unstable/session/extensions/list",
      { sessionId },
      untimed ? undefined : REQUEST_TIMEOUT_MS,
    )) as { extensions?: { extensionKey: string }[] };
    const sessionKeys = new Set(extensions.map((e) => e.extensionKey));
    const loaded = new Set([...inherited, ...sessionKeys]);
    for (const extensionKey of [...loaded].filter((n) => !kept.has(n)))
      await goose
        .request(
          "_goose/unstable/session/extensions/remove",
          { sessionId, extensionKey },
          untimed ? undefined : REQUEST_TIMEOUT_MS,
        )
        .catch((error: unknown) => {
          // Exactly goose's refusal for one the session never loaded, as a
          // reserved name absent from goose's config is: already off.
          if (
            codeOf(error) !== -32602 ||
            (error as { data?: unknown }).data !==
              `Extension '${extensionKey}' not found`
          )
            throw error;
        });
    if (allowSummon && !sessionKeys.has("summon"))
      await goose.request(
        "_goose/unstable/session/extensions/add",
        { sessionId, extension: SUMMON },
        untimed ? undefined : REQUEST_TIMEOUT_MS,
      );
  },
  // Delegated subagents spawned by `summon` inherit the session's Buzz MCP
  // server and send their own `initialize`, which needs a shared MCP session.
  // Protected Goose and sessions without `summon` keep single-claim on.
  sharedMcpSession: ({ platform, subagents }) =>
    !protectedProcess &&
    hasSummon(platform ?? defaultPlatform(protectedProcess, subagents)),
  // Appended under goose's own prompt, which carries each extension's
  // instructions. `set` replaces that prompt and renders the text as a
  // template, so ours goes in raw.
  systemPrompt: async (goose, sessionId, text, replace, untimed) => {
    await goose.request(
      "_goose/unstable/session/system-prompt/set",
      replace
        ? {
            sessionId,
            mode: "set",
            text: `{% raw %}${text.replace(/{%-?\s*endraw\s*-?%}/g, "")}{% endraw %}`,
          }
        : { sessionId, mode: "append", key: "buzz", text },
      untimed ? undefined : REQUEST_TIMEOUT_MS,
    );
  },
  steering: {
    runId: (update) => {
      if (update.sessionUpdate !== "session_info_update") return null;
      const goose = (update._meta as { goose?: { activeRunId?: unknown } })
        ?.goose;
      if (!goose || !("activeRunId" in goose)) return null;
      return typeof goose.activeRunId === "string"
        ? goose.activeRunId
        : undefined;
    },
    steer: async (goose, sessionId, runId, text) => {
      await goose.request("_goose/unstable/session/steer", {
        sessionId,
        prompt: [{ type: "text", text }],
        expectedRunId: runId,
      });
    },
  },
  select: async (goose, session, want) => {
    const configure = async (configId: string, value: string) => {
      try {
        session.offer(
          (await goose.request("session/set_config_option", {
            sessionId: session.id,
            configId,
            value,
          })) as ConfigOptions,
        );
      } catch (error) {
        throw new Error(
          `goose could not switch its ${configId} to ${value}: ${errorMessage(error)}`,
        );
      }
    };
    if (
      want.provider !== session.chosen.provider ||
      (session.chosen.model && !want.model)
    ) {
      // goose keeps the model when the provider stays the same, as it does
      // when a resumed session is put back on the provider it was saved
      // with. goose's own default provider resets it to the default model.
      const resumed = session.chosen.provider === SAVED.provider;
      if (want.provider && want.provider === session.chosen.provider)
        await configure("model", await defaultModel(goose, want.provider));
      else {
        await configure("provider", want.provider || CONFIGURED);
        if (resumed && want.provider && !want.model)
          await configure("model", await defaultModel(goose, want.provider));
      }
      session.chosen = {
        ...session.chosen,
        provider: want.provider,
        model: "",
      };
    }
    if (want.model !== session.chosen.model) {
      await configure("model", want.model);
      session.chosen = { ...session.chosen, model: want.model };
    }
    // goose keeps the level across models and providers. It has no value
    // for its own default, so a session put on a level is reopened for it.
    if (want.effort && want.effort !== session.chosen.effort) {
      await configure("thinking_effort", want.effort);
      session.chosen = { ...session.chosen, effort: want.effort };
    }
  },
});

export const GOOSE: AcpHooks = gooseHooks(false);
const PROTECTED_GOOSE: AcpHooks = gooseHooks(true);

/** Starts `goose-acp` and checks it can reach the Buzz tools. */
export const GooseProcess = {
  start: async (
    spawn: Spawn,
    launch: Readonly<{
      cwd: string;
      env?: Readonly<Record<string, string | null>>;
      /** The context size, in tokens, its sessions compact by. */
      compactAt?: number;
      serve?: ServeMcp;
      protected?: boolean;
      signal?: AbortSignal;
      makeRoom?: HostProcessOptions["makeRoom"];
      onProcess?: (goose: AcpProcess) => void;
      agent?: Readonly<{ pubkey: string; relay: string }>;
      /** Native-held secrets: a local agent's own launch asks for
       * `agent-env`, and a goose Buzz starts briefly for its device list. */
      secrets?: HostProcessOptions["secrets"];
    }>,
  ) => {
    const goose = await AcpProcess.start(
      spawn,
      launch.protected ? PROTECTED_GOOSE : GOOSE,
      {
        ...launch,
        env: {
          ...databricks(),
          ...launch.env,
          ...(launch.protected && { GOOSE_DISABLE_SESSION_NAMING: "true" }),
          // goose compacts at the lower of this and its share of the window.
          ...(launch.compactAt && {
            GOOSE_AUTO_COMPACT_TOKEN_LIMIT: String(launch.compactAt),
          }),
        },
      },
    );
    const cancel = () => void goose.kill();
    launch.signal?.addEventListener("abort", cancel, { once: true });
    try {
      launch.signal?.throwIfAborted();
      if (launch.protected) {
        const capability = (await goose.request(
          "_buzz/security/capabilities",
          {},
          REQUEST_TIMEOUT_MS,
        )) as { version?: number; enabled?: boolean };
        if (capability.version !== 2)
          throw new Error("This Goose build lacks mandatory security hooks");
        // The engine gates exactly when Buzz gives it the security bridge.
        // Engines released before it reported this omit `enabled`.
        if (
          capability.enabled !== undefined &&
          capability.enabled !== (launch.env?.BUZZ_SECURITY_URL != null)
        )
          throw new Error(
            "Protected Goose's security gate is in the wrong state",
          );
      }
      launch.signal?.throwIfAborted();
      return goose;
    } catch (error) {
      // Rejects once it has exited or `STOP_TIMEOUT_MS` has passed.
      await goose.stop(STOP_TIMEOUT_MS);
      throw error;
    } finally {
      launch.signal?.removeEventListener("abort", cancel);
    }
  },
};

async function defaultModel(goose: AcpProcess, provider: string) {
  const { entries } = (await goose.request("_goose/unstable/providers/list", {
    providerIds: [provider],
  })) as { entries: { providerId: string; defaultModel?: string }[] };
  const model = entries.find(
    (entry) => entry.providerId === provider,
  )?.defaultModel;
  if (!model) throw new Error(`goose has no default model for ${provider}`);
  return model;
}
