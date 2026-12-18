// An agent's controller: what decides, for each wake Attention found or each
// message addressed to the agent, whether it starts a turn. Exactly one runs
// per agent. The built-in behavior is no controller at all: every wake goes
// on as it always has (a watch's classifier, then the agent's lanes).
//
// A controller sees a wake after the host matched it and before it queues.
// Whatever it answers, the host keeps owning the lanes, budgets, catch-up
// and delivery, so it cannot start more work than the agent's settings
// allow. A controller that throws, times out or answers something invalid
// counts as `default`: the wake goes on as if there were none.
import type { AgentKey } from "./membership";
import type { Diagnostic } from "./routing-store";
import type { RouteValue, RoutingSet } from "./routing-records";
import type { Trigger } from "./types";

/** What a controller decides for one wake. */
export type ControllerDecision =
  /** Go on as if there were no controller: a watch's classifier runs, then
   * the wake queues. */
  | Readonly<{ type: "default" }>
  /** Start the turn now, without the watch's classifier. `note` is private
   * text added to the turn, as `deliverMention`'s note is. */
  | Readonly<{ type: "turn"; note?: string }>
  /** Wake nothing. */
  | Readonly<{ type: "drop"; reason?: string }>
  /** The controller handled it itself; no turn starts. */
  | Readonly<{ type: "handled"; summary?: string }>;

/** The wakes a controller decides. Plugin wakes and the owner's delivered
 * mentions don't come here. A timer brings no message: `default` or `turn`
 * starts its turn, and `handled` means the controller did its work, such as
 * running a function in place of the turn. */
export type RoutedTrigger = Extract<
  Trigger,
  { type: "mention" | "watch" | "catch-up" | "source" | "timer" }
>;

export type ControllerInput = Readonly<{
  agent: Readonly<{
    key: AgentKey;
    name: string;
    pubkey: string;
    /** The agent's community, as its relay URL. */
    relay: string;
    /** Whether tool protection is on for the agent: its controller can't
     * call tools then, and must not run anything for it outside that
     * protection either. */
    protected: boolean;
    /** Whether tool protection is on now; check it right before running
     * anything for the agent outside the host. */
    protectedNow?(): boolean;
  }>;
  trigger: RoutedTrigger;
  /** Aborts when the wake is no longer wanted, its time is up, the owner
   * chooses a controller again, the controller is removed, custody goes to
   * another copy of the app, the agent's runs end or it has answered. A
   * controller must not act after it aborts. */
  signal: AbortSignal;
  /** Host only: the controller did something the agent would see, such as
   * calling tool `name`, so a failure can't count as `default`. */
  acted?(name: string): void;
  /** Host only: whether the wake still wants this decision. Once false,
   * nothing the controller was given acts as the agent. */
  current?(): boolean;
}>;

/** The turn the host makes when a controller called tools and its own
 * answer can't apply. */
export type FallbackTurn = Readonly<{
  type: "turn";
  note: string;
  fallback: true;
}>;
/** A decision as the host applies it: the controller's answer, with the turn
 * to start instead if that answer goes stale after it called tools, or the
 * host's turn because it acted and then didn't answer. `interrupted` marks
 * the host's stand-in when its say was ended from outside (a pause, a
 * removal) before it answered or called anything: no verdict at all. */
export type Decided =
  | (ControllerDecision &
      Readonly<{ ifStale?: FallbackTurn; interrupted?: true }>)
  | FallbackTurn;

export type AgentController = Readonly<{
  /** Stable id, `<plugin id>` or `<plugin id>/<id>`. */
  id: string;
  title: string;
  description?: string;
  /** What a failure, timeout or invalid answer counts as: `default`
   * (built-in delivery, a watch's classifier included), or `turn` for a
   * controller that replaces classifiers. */
  failure?: "default" | "turn";
  /** Whether it runs the agent's routing records (`ctx.agents.routing`). Only
   * an agent whose controller does is offered the routing tools: nothing else
   * would run what they write. */
  routing?: true;
  route(
    input: ControllerInput,
  ): Promise<ControllerDecision> | ControllerDecision;
}>;

/** A Buzz tool's answer to a controller: its text, and whether it failed. */
export type ControllerToolResult = Readonly<{ text: string; isError: boolean }>;

/** Buzz tools a plugin's controller calls as the agent, while it decides. */
export type ControllerTools = Readonly<{
  /** Calls Buzz tool `name` as the agent, as the agent's own session would,
   * in `where`'s conversation when given: the agent's tool set,
   * plugin-added tools included, except the ones only its own turns get
   * (settings, Bestie, workspace, plugin management and handoff). A tool
   * that needs a conversation, such as one that posts, needs `where`.
   * Rejects once the decision's signal aborts. */
  callTool(
    name: string,
    args?: Readonly<Record<string, unknown>>,
    where?: Readonly<{ channel?: string; root?: string }>,
  ): Promise<ControllerToolResult>;
}>;

/** An agent's routing on its community, from `ctx.agents.routing(agent)`
 * (NIP-AP "Routing"): its route, function and settings
 * records in its attention channel, and diagnostics in its diagnostics
 * channel. The agent signs what is written. Only an agent whose Attention is
 * kept on its community has them; every call rejects otherwise. */
export type ControllerRouting = Readonly<{
  /** Every routing record, from the agent's Attention set: applied routes by
   * key (`mention` or `watch/<id>`), functions by id, the settings, and the
   * records left out with why (`skipped`). A function applies only from a
   * revision the agent or its owner signed; routes and settings trust the
   * channel's roster. A route that chooses or drops for a timer is skipped,
   * with its `entry` when it is valid and only not applied. Each entry has the
   * record's `value` as stored, and its `head`. */
  read(signal?: AbortSignal): Promise<RoutingSet>;
  /** Classifier migration (NIP-AP "Classifier migration"): writes
   * `route/watch/<watchId>` as the agent, only when the watch has no route, or
   * its route is still `migrated` and its `classifier_hash` differs from
   * `route`'s. `route` must be a `choice` with `migrated: true` and a
   * `classifier_hash`, with exactly the options `turn` and `drop`, and the
   * hash must be that of the watch's classifier now: a watch that is gone,
   * has no classifier or has another one writes nothing. A route the agent or
   * its owner wrote is never replaced. Otherwise it writes nothing and
   * resolves why. The write goes over the head it read, and decides again
   * over a newer head after a conflict. */
  migrate(
    watchId: string,
    route: Omit<RouteValue, "type">,
    signal?: AbortSignal,
  ): Promise<
    | Readonly<{ written: true; head: string | undefined }>
    | Readonly<{ written: false; reason: string }>
  >;
  /** Posts one diagnostic as the agent in its diagnostics channel, only while
   * the agent's routing settings have `telemetry` on; otherwise posts nothing.
   * Resolves the message's event id, or undefined when nothing was posted.
   * The message carries the `outcome`, `route`, `option`, `reason`, `event`
   * and `link` tags and no text of the wake. */
  diagnose(
    diagnostic: Diagnostic,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  /** The agent's diagnostics channel: hidden, private, its owner's and the
   * agent's, and any agents its owner adds. Made on first use. */
  diagnosticsChannel(signal?: AbortSignal): Promise<string>;
}>;

/** A controller as a plugin registers it, with `ctx.agents.registerController`.
 * Its `id` is local to the plugin: the host stores `<plugin id>/<id>`. */
export type PluginController = Readonly<{
  id: string;
  title: string;
  description?: string;
  /** What its failure counts as; see `AgentController.failure`. */
  failure?: "default" | "turn";
  /** Set when it runs the agent's routing records (`ctx.agents.routing`), so
   * an agent that chooses it gets the routing tools (`attn_route_*`,
   * `attn_fn_*`, `attn_telemetry`); no other agent does. */
  routing?: true;
  route(
    input: Omit<ControllerInput, "acted"> &
      Readonly<{ tools: ControllerTools }>,
  ): Promise<ControllerDecision> | ControllerDecision;
}>;

/** How long a controller may take to decide one wake. */
export const CONTROLLER_DECISION_MS = 30_000;

const DEFAULT: ControllerDecision = { type: "default" };

export const routedTrigger = (trigger: Trigger): trigger is RoutedTrigger =>
  trigger.type === "mention" ||
  trigger.type === "watch" ||
  trigger.type === "catch-up" ||
  trigger.type === "source" ||
  trigger.type === "timer";

/** A controller's decision, never rejecting: a failure, a timeout, an abort
 * or an invalid answer is `default`, unless the controller had already acted.
 * Then it is a turn that says what it did, so the agent neither misses the
 * wake nor repeats the work. */
export async function decide(
  controller: AgentController,
  input: Omit<ControllerInput, "signal" | "acted">,
  signal: AbortSignal,
  timeoutMs = CONTROLLER_DECISION_MS,
): Promise<Decided> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  // Aborted however the decision ends, so nothing it was given (its tools)
  // works once it has answered.
  const ended = new AbortController();
  const both = AbortSignal.any([signal, deadline.signal, ended.signal]);
  const acted = new Set<string>();
  const turn = (why: string): FallbackTurn => ({
    type: "turn",
    note: `The agent's controller ${why} after calling ${[...acted].join(", ")}. Those calls may have taken effect: check before repeating them.`,
    fallback: true,
  });
  const fallback = (why: string): Decided =>
    acted.size
      ? turn(why)
      : controller.failure === "turn"
        ? // Not the host's fallback: nothing was done, so once stale it
          // counts as `default` like any answer.
          {
            type: "turn",
            note: `The agent's controller ${why}, so this wake starts a turn.`,
          }
        : DEFAULT;
  try {
    // Listening before `route` runs: it may end its own say as it runs,
    // such as by removing its registration.
    const stopped = new Promise<undefined>((resolve) => {
      if (both.aborted) resolve(undefined);
      else
        both.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
    });
    const answer = await Promise.race([
      Promise.resolve(
        controller.route({
          ...input,
          signal: both,
          acted: (name) => acted.add(name),
        }),
      ),
      stopped,
    ]);
    if (answer === undefined) {
      if (deadline.signal.aborted) return fallback("ran out of time");
      const stood = fallback("was stopped");
      return !acted.size && signal.aborted && !("fallback" in stood)
        ? { ...stood, interrupted: true }
        : stood;
    }
    if (!valid(answer)) return fallback("answered something invalid");
    // Kept in case the answer is stale by the time it applies, so the agent
    // still hears of the calls.
    return acted.size
      ? {
          ...own(answer),
          ifStale: turn("answered, but no longer decides this wake,"),
        }
      : own(answer);
  } catch (error) {
    console.warn(`Controller ${controller.id} could not decide a wake`, error);
    return fallback("failed");
  } finally {
    clearTimeout(timer);
    ended.abort();
  }
}

/** The answer's own fields only, so a controller can't pass for the host. */
function own(answer: ControllerDecision): ControllerDecision {
  switch (answer.type) {
    case "default":
      return DEFAULT;
    case "turn":
      return answer.note === undefined
        ? { type: "turn" }
        : { type: "turn", note: answer.note };
    case "drop":
      return answer.reason === undefined
        ? { type: "drop" }
        : { type: "drop", reason: answer.reason };
    case "handled":
      return answer.summary === undefined
        ? { type: "handled" }
        : { type: "handled", summary: answer.summary };
  }
}

function valid(answer: unknown): answer is ControllerDecision {
  if (!answer || typeof answer !== "object") return false;
  const { type } = answer as { type?: unknown };
  const text = (key: string) => {
    const value = (answer as Record<string, unknown>)[key];
    return value === undefined || typeof value === "string";
  };
  switch (type) {
    case "default":
      return true;
    case "turn":
      return text("note");
    case "drop":
      return text("reason");
    case "handled":
      return text("summary");
    default:
      return false;
  }
}

/** Controllers registered on this copy of Buzz, by id. */
export class Controllers {
  private readonly byId = new Map<
    string,
    Readonly<{ controller: AgentController; registration: object }>
  >();
  /** `removed` hears each removal at once, so decisions under it stop. */
  constructor(private readonly removed: () => void = () => {}) {}
  add(controller: AgentController): () => void {
    if (this.byId.has(controller.id))
      throw new Error(
        `A controller named ${controller.id} is already registered`,
      );
    // New for each registration, even of the same object again, so a
    // decision made under an earlier one has no say.
    const entry = Object.freeze({ controller, registration: {} });
    this.byId.set(controller.id, entry);
    return () => {
      if (this.byId.get(controller.id) !== entry) return;
      this.byId.delete(controller.id);
      this.removed();
    };
  }
  get(id: string | undefined): AgentController | undefined {
    return id === undefined ? undefined : this.byId.get(id)?.controller;
  }
  /** The current registration of controller `id`. */
  registration(id: string | undefined): object | undefined {
    return id === undefined ? undefined : this.byId.get(id)?.registration;
  }
  list(): readonly AgentController[] {
    return [...this.byId.values()].map(({ controller }) => controller);
  }
}
