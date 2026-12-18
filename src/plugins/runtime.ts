import type { Context, Fiber } from "@deepseek-ai/cordis";
import type { PluginModule } from "./api";
import type { PluginInfo } from "./types";
import { withTimeout } from "./timeout.ts";
import { bundledOwner, issuedOwner } from "./provenance";
import type {} from "./status";

export type PluginState = {
  revision: string;
  status: "starting" | "active" | "failed";
  error: string | null;
};
export type PluginStates = Record<string, PluginState>;
type Entry = {
  plugin: PluginInfo;
  cancelled: boolean;
  failed: boolean;
  fiber?: Fiber;
  unwatch?: () => void;
  stopped?: Promise<void>;
  predecessor: Promise<void>;
};

/** The longest an older revision stays loaded beside its replacement while
 * its agent work drains. */
export const DRAIN_LIMIT_MS = 60 * 60_000;

/** Whether two revisions hold the same host access. A draining revision
 * keeps its own grants, so it may stay loaded only when the update changes
 * none of them. */
function sameAccess(left: PluginInfo, right: PluginInfo) {
  return (
    left.source === right.source &&
    canonical(left.manifest.host) === canonical(right.manifest.host)
  );
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

// Cordis 4.0.2 erases its FiberState const enum from the published JavaScript.
// Keep the version-specific values here, at the lifecycle adapter boundary.
const cordisState = { active: 2, failed: 3, disposed: 4 } as const;

const grantsAgentEnv = (plugin: PluginInfo) =>
  plugin.manifest.host?.processes?.some(
    (process) => process.agentEnv === true,
  ) === true;

const sameRevisionAndAgentEnv = (left: PluginInfo, right: PluginInfo) =>
  left.revision === right.revision &&
  grantsAgentEnv(left) === grantsAgentEnv(right);

// Internal Cordis adapter. The manager owns configuration; this owns execution.
export class PluginRuntime {
  private readonly root: Context;
  private readonly entries = new Map<string, Entry>();
  /** Replaced revisions that stay loaded until their agent work ends. */
  private readonly draining = new Set<Entry>();
  private drain: ((id: string) => Promise<void> | undefined) | undefined;
  private states: PluginStates = {};
  private closed = false;

  private readonly load: (plugin: PluginInfo) => Promise<PluginModule>;
  private readonly listeners = new Set<() => void>();
  private readonly timeoutMs: number;

  constructor(
    root: Context,
    load: (plugin: PluginInfo) => Promise<PluginModule>,
    timeoutMs = 10_000,
    /** Whether the manager is still reading which plugins to run. */
    configuring = () => false,
  ) {
    this.root = root;
    this.load = load;
    root.provide("pluginStatus", {
      isActive: this.isActive,
      promptSections: (id) => {
        const entry = this.entries.get(id);
        return entry && this.isActive(id, entry.plugin.revision)
          ? entry.plugin.manifest.host?.agentPromptSections
          : undefined;
      },
      on: (id) => id in this.states,
      name: (id) =>
        id in this.states
          ? this.entries.get(id)?.plugin.manifest.name
          : undefined,
      list: () =>
        Object.entries(this.states).flatMap(([id, { status }]) => {
          const source = this.entries.get(id)?.plugin.source;
          return source ? [{ id, source, status }] : [];
        }),
      subscribe: this.subscribe,
      settled: () =>
        !configuring() &&
        Object.values(this.states).every(({ status }) => status !== "starting"),
      bundledSettled: () =>
        !configuring() &&
        [...this.entries].every(
          ([id, { plugin }]) =>
            plugin.source !== "bundled" ||
            this.states[id]?.status !== "starting",
        ),
    });
    this.timeoutMs = timeoutMs;
  }

  snapshot = () => this.states;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  isActive = (id: string, revision: string) => {
    const activation = this.states[id];
    return activation?.status === "active" && activation.revision === revision;
  };
  private publish() {
    for (const listener of this.listeners) listener();
  }
  /** Lets a replaced plugin's work finish: `drain(id)` returns a promise
   * that settles when the work ends, or nothing when there is none. While
   * it is pending, the old revision stays loaded beside the new one, up to
   * `DRAIN_LIMIT_MS`. */
  drainReplaced(drain: (id: string) => Promise<void> | undefined) {
    this.drain = drain;
    return () => {
      if (this.drain === drain) this.drain = undefined;
    };
  }

  // The manager chooses desired plugins; this adapter owns only their execution.
  reconcile(plugins: readonly PluginInfo[], retryId?: string) {
    if (this.closed) return;
    const wanted = new Map(
      plugins.map((plugin) => [plugin.manifest.id, plugin]),
    );
    for (const [id, entry] of this.entries) {
      const next = wanted.get(id);
      if (
        next &&
        sameRevisionAndAgentEnv(next, entry.plugin) &&
        !entry.cancelled &&
        !(id === retryId && entry.failed)
      )
        continue;
      const drained =
        next &&
        sameAccess(entry.plugin, next) &&
        !entry.cancelled &&
        this.states[id]?.status === "active" &&
        this.states[id]?.revision === entry.plugin.revision
          ? this.drain?.(id)
          : undefined;
      if (drained) this.retire(entry, drained);
      // Keep the entry as a teardown barrier: rapid disable/enable must also wait.
      else void this.stop(entry).catch(() => {});
      if (id in this.states) {
        const { [id]: _removed, ...rest } = this.states;
        this.states = rest;
        this.publish();
      }
    }
    // Turning a plugin off ends its draining revisions too, and so does an
    // update to host access that they don't share.
    for (const entry of this.draining) {
      const next = wanted.get(entry.plugin.manifest.id);
      if (!next || !sameAccess(entry.plugin, next))
        void this.stop(entry).catch(() => {});
    }
    for (const [id, plugin] of wanted) {
      const previous = this.entries.get(id);
      if (
        previous &&
        !previous.cancelled &&
        sameRevisionAndAgentEnv(previous.plugin, plugin)
      )
        continue;
      // A draining copy of the same revision (a quick roll back) shares its
      // contribution keys, so it stops before the new copy starts.
      const replaced = [...this.draining].filter(
        (other) =>
          other.plugin.manifest.id === id &&
          other.plugin.revision === plugin.revision,
      );
      if (previous && !this.draining.has(previous)) replaced.push(previous);
      const entry: Entry = {
        plugin,
        cancelled: false,
        failed: false,
        predecessor: Promise.all(
          replaced.map((other) => this.stop(other)),
        ).then(() => {}),
      };
      this.entries.set(id, entry);
      this.update(entry, "starting", null);
      void this.start(entry);
    }
    // Configuration can settle without changing the desired activations.
    this.publish();
  }

  private update(
    entry: Entry,
    status: PluginState["status"],
    error: string | null,
  ) {
    if (
      this.closed ||
      entry.cancelled ||
      this.entries.get(entry.plugin.manifest.id) !== entry
    )
      return;
    const current = this.states[entry.plugin.manifest.id];
    if (current?.status === status && current.error === error) return;
    this.states = {
      ...this.states,
      [entry.plugin.manifest.id]: {
        revision: entry.plugin.revision,
        status,
        error,
      },
    };
    this.publish();
  }

  private async start(entry: Entry) {
    try {
      await withTimeout(
        entry.predecessor,
        "Previous plugin cleanup timed out; restart the app",
        this.timeoutMs,
      );
      if (entry.cancelled) return;
      const module = await withTimeout(
        this.load(entry.plugin),
        "Plugin loading timed out",
        this.timeoutMs,
      );
      if (entry.cancelled) return;
      const owner = issuedOwner(
        Object.freeze({
          id: entry.plugin.manifest.id,
          revision: entry.plugin.revision,
          agentHooks: Object.freeze([
            ...(entry.plugin.manifest.host?.agentHooks ?? []),
          ]),
          agentExecution: Object.freeze([
            ...(entry.plugin.manifest.host?.agentExecution ?? []),
          ]),
          agentPromptSections: Object.freeze([
            ...(entry.plugin.manifest.host?.agentPromptSections ?? []),
          ]),
          webhookGateway: entry.plugin.manifest.host?.webhookGateway === true,
          deviceSettingWrites:
            entry.plugin.manifest.host?.deviceSettingWrites === true,
          pluginSettingWrites:
            entry.plugin.manifest.host?.pluginSettingWrites === true,
          secretSlots: Object.freeze(
            (entry.plugin.manifest.host?.secrets ?? [])
              .slice(0, 16)
              .map((slot) => slot.id),
          ),
          agentInstructionReads:
            entry.plugin.manifest.host?.agentInstructionReads === true,
          agentEnv: grantsAgentEnv(entry.plugin),
        }),
      );
      // The loader runs only the host's own module for a bundled source.
      const scope = this.root.extend({
        pluginOwner:
          entry.plugin.source === "bundled" ? bundledOwner(owner) : owner,
      });
      const fiber = scope.plugin({
        name: entry.plugin.manifest.id,
        inject: module.inject ?? [],
        apply: (ctx: Context) => module.apply(ctx),
      });
      entry.fiber = fiber;
      this.watch(entry, fiber);
    } catch (reason) {
      this.fail(entry, reason);
    }
  }

  private watch(entry: Entry, fiber: Fiber) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (entry.cancelled || entry.failed) return;
      if (fiber.state === cordisState.active) {
        clearTimeout(timer);
        timer = undefined;
        this.update(entry, "active", null);
      } else if (fiber.state === cordisState.failed) {
        // await() retrieves the startup error, but does not wait for missing
        // dependencies. Only the ACTIVE state means contributions are ready.
        void fiber.await().catch((reason) => this.fail(entry, reason));
      } else if (fiber.state === cordisState.disposed) {
        this.fail(entry, new Error("Plugin was disposed"));
      } else {
        this.update(entry, "starting", null);
        timer ??= setTimeout(
          () => this.fail(entry, new Error("Plugin activation timed out")),
          this.timeoutMs,
        );
      }
    };
    const unsubscribe = this.root.on("internal/status", (changed) => {
      // ctx.plugin() returns a wrapper; events carry the underlying fiber.
      if (changed.ctx === fiber.ctx) refresh();
    });
    entry.unwatch = () => {
      clearTimeout(timer);
      unsubscribe();
    };
    refresh();
  }

  private fail(entry: Entry, reason: unknown) {
    if (entry.cancelled || entry.failed) return;
    entry.failed = true;
    entry.unwatch?.();
    this.update(entry, "failed", String(reason));
    // Failure stays visible until an explicit retry. Retain the cleanup barrier
    // so replacement also waits for disposal started by a timeout or error.
    if (entry.fiber) {
      entry.stopped ??= entry.fiber.dispose();
      void entry.stopped.catch(() => {});
    }
  }

  /** Keeps a replaced revision loaded until `drained` settles or the limit
   * passes. Its contributions leave every snapshot at once, since only the
   * new revision is active. */
  private retire(entry: Entry, drained: Promise<void>) {
    entry.cancelled = true;
    entry.unwatch?.();
    this.draining.add(entry);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DRAIN_LIMIT_MS);
    });
    void Promise.race([drained.catch(() => {}), limit])
      .then(() => {
        clearTimeout(timer);
        return this.stop(entry);
      })
      .catch(() => {})
      .finally(() => this.draining.delete(entry));
  }

  private stop(entry: Entry): Promise<void> {
    entry.cancelled = true;
    entry.unwatch?.();
    entry.stopped ??= Promise.all([
      entry.predecessor,
      entry.fiber?.dispose(),
    ]).then(() => {});
    return entry.stopped;
  }

  async dispose() {
    this.closed = true;
    const cleanup = [...this.entries.values(), ...this.draining].map((entry) =>
      this.stop(entry),
    );
    this.states = {};
    this.publish();
    await Promise.all(cleanup);
  }
}
